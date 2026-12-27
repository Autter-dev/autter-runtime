import type { IncomingMessage, ServerResponse } from "node:http";
import { RateLimiter, withClient, type DecoyAnswer, type DecoyRequest, type RateLimitOptions } from "@autter/runtime-core";
import { answerKoa, clientHash, fetchDecoyRequest, leaveOutOfTraffic, nodeDecoyRequest, sendDecoy, toResponse, type KoaDecoyContext } from "./decoys.js";
import { emitDecoyEvent } from "./logger.js";

export type { RateLimitOptions as AutterRateLimitOptions } from "@autter/runtime-core";

/**
 * Per-visitor rate limits for Node servers (the rules: runtime-core
 * rate-limit.ts). Every call has its own counts, so an app can mount several.
 * A limited request is recorded once a minute a visitor and gets no request
 * summary. `AUTTER_RATE_LIMIT=off` or `watch` overrides `respond`.
 */
function limiter(options: RateLimitOptions): (request: () => DecoyRequest) => DecoyAnswer | null {
	const limits = new RateLimiter(options, process.env.AUTTER_RATE_LIMIT);
	return (request) => {
		try {
			const over = limits.check(request());
			if (!over) return null;
			if (over.event) {
				const { message, attributes } = withClient(over.event, clientHash(over.clientText));
				emitDecoyEvent(message, attributes);
			}
			return over.deny;
		} catch {
			return null; // the app answers as if there were no limits
		}
	};
}

/**
 * Express (4/5) / Connect middleware, after `autterRequests()` and before your
 * routes:
 *
 *   app.use(autterRateLimit({ perMinute: 300, paths: { "/api/login": 10 }, respond: "block" }));
 *
 * Behind a proxy, set `trust proxy` to the number of proxies.
 */
export function autterRateLimit(options: RateLimitOptions) {
	const limit = limiter(options);
	return function autterRateLimitMiddleware(req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): void {
		const denied = limit(() => nodeDecoyRequest(req));
		if (denied) sendDecoy(req, res, denied);
		else next();
	};
}

/** Fastify (4/5) plugin. Behind a proxy, set `trustProxy` to your proxies' addresses. */
export function autterFastifyRateLimit(
	fastify: { addHook(name: string, hook: (...args: never[]) => unknown): unknown },
	options: RateLimitOptions | undefined,
	done: (error?: Error) => void,
): void {
	const limit = limiter(options ?? {});
	fastify.addHook("onRequest", ((
		request: { raw: IncomingMessage; ip?: string },
		reply: { code(status: number): { headers(values: Record<string, string>): { send(body: string): unknown } } },
		next: () => void,
	) => {
		const denied = limit(() => nodeDecoyRequest(request.raw, request.ip));
		if (!denied) return next();
		leaveOutOfTraffic(request.raw);
		reply.code(denied.status).headers(denied.headers).send(denied.body);
	}) as never);
	done();
}
(autterFastifyRateLimit as unknown as Record<symbol, unknown>)[Symbol.for("skip-override")] = true;
(autterFastifyRateLimit as unknown as Record<symbol, unknown>)[Symbol.for("fastify.display-name")] = "autter-runtime-rate-limit";

/** Koa (2/3) middleware, before your routes. */
export function autterKoaRateLimit(options: RateLimitOptions) {
	const limit = limiter(options);
	return async function autterKoaRateLimitMiddleware(ctx: KoaDecoyContext, next: () => Promise<unknown>): Promise<void> {
		const denied = limit(() => nodeDecoyRequest(ctx.req, ctx.ip));
		if (denied) answerKoa(ctx, denied);
		else await next();
	};
}

export interface AutterFetchRateLimitOptions extends RateLimitOptions {
	/** The client's address, from what your host sets itself. Without it nobody is limited. */
	clientAddress?: (request: Request) => string | null | undefined;
}

/** Wrap a whole fetch-style app (Hono, Remix, `Bun.serve`). */
export function autterFetchRateLimit<A extends unknown[]>(
	handler: (request: Request, ...rest: A) => Response | Promise<Response>,
	options: AutterFetchRateLimitOptions,
): (request: Request, ...rest: A) => Promise<Response> {
	const { clientAddress, ...rules } = options;
	const limit = limiter(rules);
	return async (request, ...rest) => {
		const denied = limit(() => fetchDecoyRequest(request, clientAddress));
		return denied ? toResponse(request, denied) : handler(request, ...rest);
	};
}
