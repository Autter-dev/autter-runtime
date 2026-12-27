import type { IncomingMessage, ServerResponse } from "node:http";
import { withClient, type DecoyAnswer, type DecoyEvent, type DecoyRequest } from "@autter/runtime-core";
import { answerKoa, clientHash, fetchDecoyRequest, leaveOutOfTraffic, nodeDecoyRequest, sendDecoy, toResponse, type KoaDecoyContext } from "./decoys.js";
import { emitDecoyEvent } from "./logger.js";

/** @internal What turns a request away before the app sees it, or null. Never throws. */
export type Gate = (request: () => DecoyRequest) => DecoyAnswer | null;

/** @internal Runs one set of rules (rate limits, access rules) and records what they did. */
export function gateOf(
	check: (request: DecoyRequest) => { event: DecoyEvent | null; deny: DecoyAnswer | null; clientText: string } | null,
	prefix: string,
): Gate {
	return (request) => {
		try {
			const denied = check(request());
			if (!denied) return null;
			if (denied.event) {
				const { message, attributes } = withClient(denied.event, denied.clientText && clientHash(denied.clientText), prefix);
				emitDecoyEvent(message, attributes);
			}
			return denied.deny;
		} catch {
			return null; // the app answers as if there were no rules
		}
	};
}

/** @internal */
export function expressGate(gate: Gate) {
	return function autterGateMiddleware(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
		const denied = gate(() => nodeDecoyRequest(req));
		if (denied) sendDecoy(req, res, denied);
		else next();
	};
}

/** @internal */
export interface FastifyGateInstance {
	addHook(name: string, hook: (...args: never[]) => unknown): unknown;
}

/** @internal Adds the hook of a Fastify plugin. */
export function addFastifyGate(fastify: FastifyGateInstance, gate: Gate): void {
	fastify.addHook("onRequest", ((
		request: { raw: IncomingMessage; ip?: string },
		reply: { code(status: number): { headers(values: Record<string, string>): { send(body: string): unknown } } },
		next: () => void,
	) => {
		const denied = gate(() => nodeDecoyRequest(request.raw, request.ip));
		if (!denied) return next();
		leaveOutOfTraffic(request.raw);
		reply.code(denied.status).headers(denied.headers).send(denied.body);
	}) as never);
}

/** @internal Its hooks cover every route, not only those of the plugin. */
export function coversEveryRoute(plugin: unknown, name: string): void {
	const marks = plugin as Record<symbol, unknown>;
	marks[Symbol.for("skip-override")] = true;
	marks[Symbol.for("fastify.display-name")] = name;
}

/** @internal */
export function koaGate(gate: Gate) {
	return async function autterKoaGateMiddleware(ctx: KoaDecoyContext, next: () => Promise<unknown>): Promise<void> {
		const denied = gate(() => nodeDecoyRequest(ctx.req, ctx.ip));
		if (denied) answerKoa(ctx, denied);
		else await next();
	};
}

/** @internal */
export function fetchGate<A extends unknown[]>(
	handler: (request: Request, ...rest: A) => Response | Promise<Response>,
	gate: Gate,
	clientAddress: ((request: Request) => string | null | undefined) | undefined,
): (request: Request, ...rest: A) => Promise<Response> {
	return async (request, ...rest) => {
		const denied = gate(() => fetchDecoyRequest(request, clientAddress));
		return denied ? toResponse(request, denied) : handler(request, ...rest);
	};
}
