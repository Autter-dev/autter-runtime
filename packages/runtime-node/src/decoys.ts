import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
	DECOY_SECRET_MIN_LENGTH,
	DecoyEngine,
	type DecoyAnswer,
	type DecoyEvent,
	type DecoyOptions,
	type DecoyPlan,
	type DecoyRequest,
} from "@autter/runtime-core";
import { emitDecoyEvent, loggerApiKey } from "./logger.js";
import { sharedSlot } from "./shared.js";

export type { DecoyOptions as AutterDecoyOptions } from "@autter/runtime-core";

/**
 * Decoys, prediction and blocking for Node servers (runtime-core
 * decoy-engine.ts holds the rules). Off until the app mounts one of the
 * functions below:
 *
 * - Express / Connect: `app.use(autterDecoys())` after your routes.
 * - Fastify: `app.register(autterFastifyDecoys)`.
 * - Koa: `app.use(autterKoaDecoys())` first.
 * - fetch-style apps: `autterFetchDecoys(handler)`.
 *
 * Each one also starts the check that `autterRequests` makes at the start of
 * every request (the others make it themselves): whether it carries
 * a planted credential, and whether its client is blocked.
 *
 * Without a secret (the ingest key, `secret`, or AUTTER_DECOY_SECRET) nothing
 * is planted, answered or blocked. `AUTTER_DECOYS=off` turns all of it off;
 * `AUTTER_DEFENCE=off` or `watch` only the blocking. `AUTTER_DECOY_TRAP` is the
 * address of a trap for visitors who follow a decoy, `off` for none.
 */

interface DecoySlot {
	engine: DecoyEngine | null;
	secret: string | null;
}
/** One engine a process: every copy of this package follows the same trails. */
const slot = sharedSlot<DecoySlot>("decoys", () => ({ engine: null, secret: null }));

const CHECKED = Symbol.for("autter.runtime.decoys.checked");

/** Set by requests.ts. */
const REQUEST_STATE = Symbol.for("autter.runtime.request");

/** @internal The decoy has its own record; the request itself is not the app's traffic, so it gets no summary. */
export function leaveOutOfTraffic(req: IncomingMessage): void {
	const state = (req as unknown as Record<symbol, { sealed?: boolean } | undefined>)[REQUEST_STATE];
	if (state) state.sealed = true;
}

const isOff = (value: string | undefined): boolean => /^(?:off|0|false)$/i.test(value?.trim() ?? "");

function activate(options: DecoyOptions): void {
	slot.secret = options.secret ?? process.env.AUTTER_DECOY_SECRET ?? null;
	slot.engine = isOff(process.env.AUTTER_DECOYS) ? null : new DecoyEngine(options, process.env.AUTTER_DEFENCE, process.env.AUTTER_DECOY_TRAP);
}

let warned = false;
function signer(): ((text: string) => string) | null {
	const secret = slot.secret ?? loggerApiKey();
	if (!secret || secret.length < DECOY_SECRET_MIN_LENGTH) {
		if (!warned) {
			warned = true;
			console.warn(
				`[autter-runtime] decoys are off: they need the ingest key or a secret of at least ${DECOY_SECRET_MIN_LENGTH} characters (AUTTER_DECOY_SECRET)`,
			);
		}
		return null;
	}
	return (text) => createHmac("sha256", secret).update(text).digest("hex");
}

/** @internal The keyed hash of a client, the same one its decoys carry. "" without a secret. */
export function clientHash(text: string): string {
	const secret = slot.secret ?? process.env.AUTTER_DECOY_SECRET ?? loggerApiKey();
	return secret && secret.length >= DECOY_SECRET_MIN_LENGTH ? createHmac("sha256", secret).update(text).digest("hex") : "";
}

const newId = (): string => randomBytes(6).toString("hex");

function record(events: readonly DecoyEvent[]): void {
	for (const event of events) emitDecoyEvent(event.message, event.attributes);
}

/** @internal The answer that turns this request away, or null. Never throws. */
export function decoyGate(request: () => DecoyRequest): DecoyAnswer | null {
	const engine = slot.engine;
	if (!engine) return null;
	try {
		const plan = engine.plan(request(), newId);
		if (!plan) return null;
		const sign = signer();
		if (!sign) return null;
		const { events, deny } = engine.begin(plan, sign);
		record(events);
		return deny;
	} catch {
		return null; // the app answers as if there were no decoys
	}
}

/** The decoy for a request the app has no route for, or null. Never throws. */
function decoyFor(request: () => DecoyRequest): DecoyAnswer | null {
	const engine = slot.engine;
	if (!engine) return null;
	try {
		const plan: DecoyPlan | null = engine.plan(request(), newId);
		if (!plan?.match && !plan?.door) return null;
		const sign = signer();
		const served = sign && engine.answer(plan, sign);
		if (!served) return null;
		record(served.events);
		return served.answer;
	} catch {
		return null;
	}
}

const one = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value.join(", ") : value);

/** @internal `address` is what the framework resolved (Express and Fastify `req.ip`). */
export function nodeDecoyRequest(req: IncomingMessage, address?: unknown): DecoyRequest {
	const peer = req.socket?.remoteAddress;
	const resolved = address ?? (req as IncomingMessage & { ip?: unknown }).ip;
	return {
		method: req.method ?? "GET",
		url: (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "/",
		header: (name) => one(req.headers[name]),
		address: typeof resolved === "string" ? resolved : peer,
		peer,
	};
}

/** @internal Once per request, whoever asks first. */
export function gateNodeRequest(req: IncomingMessage, address?: unknown): DecoyAnswer | null {
	if (!slot.engine) return null;
	const marked = req as unknown as Record<symbol, unknown>;
	if (marked[CHECKED]) return null;
	marked[CHECKED] = true;
	return decoyGate(() => nodeDecoyRequest(req, address));
}

/** @internal */
export function sendDecoy(req: IncomingMessage, res: ServerResponse, answer: DecoyAnswer): void {
	leaveOutOfTraffic(req);
	res.statusCode = answer.status;
	for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
	res.setHeader("content-length", Buffer.byteLength(answer.body));
	res.end(req.method === "HEAD" ? undefined : answer.body);
}

/**
 * Express (4/5) / Connect middleware. Mount it after your routes and before
 * your own 404 handler or single-page-app fallback, so it only ever sees
 * requests nothing else answered:
 *
 *   app.use(autterRequests());
 *   app.use("/api", routes);
 *   app.use(autterDecoys({ respond: "block" }));
 *
 * Blocking needs `autterRequests()` too: it is what sees requests before your
 * routes do. Behind a proxy, set Express's `trust proxy` to the number of
 * proxies (not `true`, which believes any address a client sends).
 */
export function autterDecoys(options: DecoyOptions = {}) {
	activate(options);
	return function autterDecoysMiddleware(
		req: IncomingMessage,
		res: ServerResponse,
		next: (error?: unknown) => void,
	): void {
		const answer = res.headersSent ? null : (gateNodeRequest(req) ?? decoyFor(() => nodeDecoyRequest(req)));
		if (answer) sendDecoy(req, res, answer);
		else next();
	};
}

interface FastifyDecoyRequest {
	raw: IncomingMessage;
	ip?: string;
	is404?: boolean;
}
interface FastifyDecoyReply {
	code(status: number): FastifyDecoyReply;
	headers(values: Record<string, string>): FastifyDecoyReply;
	send(body: string): unknown;
}

/**
 * Fastify (4/5) plugin: `app.register(autterFastifyDecoys, { respond: "block" })`.
 * Register it after `autterFastify`. It answers decoys only for requests no
 * route matched. Behind a proxy, set Fastify's `trustProxy` to your proxies'
 * addresses: with a number Fastify believes no forwarded address, so nobody
 * can be told apart and nobody is blocked.
 */
export function autterFastifyDecoys(
	fastify: { addHook(name: string, hook: (...args: never[]) => unknown): unknown },
	options: DecoyOptions | undefined,
	done: (error?: Error) => void,
): void {
	activate(options ?? {});
	fastify.addHook("onRequest", ((request: FastifyDecoyRequest, reply: FastifyDecoyReply, next: () => void) => {
		const view = () => nodeDecoyRequest(request.raw, request.ip);
		const answer = gateNodeRequest(request.raw, request.ip) ?? (request.is404 === true ? decoyFor(view) : null);
		if (!answer) return next();
		leaveOutOfTraffic(request.raw);
		reply.code(answer.status).headers(answer.headers).send(answer.body);
	}) as never);
	done();
}
(autterFastifyDecoys as unknown as Record<symbol, unknown>)[Symbol.for("skip-override")] = true;
(autterFastifyDecoys as unknown as Record<symbol, unknown>)[Symbol.for("fastify.display-name")] =
	"autter-runtime-decoys";

/** @internal */
export interface KoaDecoyContext {
	req: IncomingMessage;
	ip?: string;
	status: number;
	body?: unknown;
	respond?: boolean;
	headerSent?: boolean;
	set(headers: Record<string, string>): void;
}

/** @internal */
export function answerKoa(ctx: KoaDecoyContext, answer: DecoyAnswer): void {
	leaveOutOfTraffic(ctx.req);
	ctx.status = answer.status;
	ctx.set(answer.headers);
	ctx.body = answer.body;
	ctx.status = answer.status;
}

/** Koa (2/3) middleware: `app.use(autterKoaDecoys())`, before your routes. */
export function autterKoaDecoys(options: DecoyOptions = {}) {
	activate(options);
	return async function autterKoaDecoysMiddleware(ctx: KoaDecoyContext, next: () => Promise<unknown>): Promise<void> {
		const denied = gateNodeRequest(ctx.req, ctx.ip);
		if (denied) {
			answerKoa(ctx, denied);
			return;
		}
		await next();
		if (ctx.status !== 404 || (ctx.body !== undefined && ctx.body !== null) || ctx.respond === false || ctx.headerSent) return;
		const answer = decoyFor(() => nodeDecoyRequest(ctx.req, ctx.ip));
		if (answer) answerKoa(ctx, answer);
	};
}

export interface AutterFetchDecoyOptions extends DecoyOptions {
	/**
	 * The client's address. A fetch `Request` has none, and any client can send
	 * an `X-Forwarded-For` header, so without this nobody is blocked. Read it
	 * from what your host sets itself, e.g. `(r) => r.headers.get("fly-client-ip")`.
	 */
	clientAddress?: (request: Request) => string | null | undefined;
}

/** @internal */
export function fetchDecoyRequest(request: Request, address?: AutterFetchDecoyOptions["clientAddress"]): DecoyRequest {
	const url = new URL(request.url, "http://localhost");
	return {
		method: request.method,
		url: url.pathname + url.search,
		header: (name) => request.headers.get(name) ?? undefined,
		address: address?.(request) ?? undefined,
	};
}

/** @internal */
export const toResponse = (request: Request, answer: DecoyAnswer): Response =>
	new Response(request.method === "HEAD" ? null : answer.body, { status: answer.status, headers: answer.headers });

/**
 * Wrap a whole fetch-style app (Hono, Remix, `Bun.serve`): a 404 it returns
 * for a decoy path becomes the decoy.
 *
 *   export default { fetch: autterFetchDecoys(app.fetch) };
 */
export function autterFetchDecoys<A extends unknown[]>(
	handler: (request: Request, ...rest: A) => Response | Promise<Response>,
	options: AutterFetchDecoyOptions = {},
): (request: Request, ...rest: A) => Promise<Response> {
	const { clientAddress, ...rules } = options;
	activate(rules);
	return async (request, ...rest) => {
		const view = () => fetchDecoyRequest(request, clientAddress);
		const denied = decoyGate(view);
		if (denied) return toResponse(request, denied);
		const response = await handler(request, ...rest);
		const answer = response.status === 404 ? decoyFor(view) : null;
		return answer ? toResponse(request, answer) : response;
	};
}
