import type { IncomingMessage, ServerResponse } from "node:http";
import { AsyncResource } from "node:async_hooks";
import { context, trace, type Attributes, type SpanContext } from "@opentelemetry/api";
import { getRPCMetadata, RPCType } from "@opentelemetry/core";
import {
	DEFAULT_REQUEST_ID_HEADER,
	RuntimeError,
	compileIgnore,
	errorCodeOf,
	normalizeRoutePath,
	requestOutcome,
	resolveRequestId,
	responseStatusOf,
	toClientError,
	type AttackDetectionOptions,
} from "@autter/runtime-core";
import {
	createRequestState,
	currentOperation,
	emitSummary,
	flushRuntimeLogs,
	local,
	noteOperationError,
	reportExplicitFailure,
	type OperationState,
} from "./logger.js";
import { isCaptured, markCaptured } from "./captured.js";
import { fetchAttackSignals, nodeAttackSignals } from "./attack-detection.js";
import { gateNodeRequest, sendDecoy } from "./decoys.js";
import { fetchInput, nodeInput } from "./request-input.js";

export { markCaptured } from "./captured.js";

/**
 * Request wide events: one `kind: "request"` summary per HTTP request with
 * method, route template, status, outcome, duration, the request id, the
 * context set via `runtimeContext.set()` from anywhere in the request, inline
 * messages and child operations (linked by parent id). Always kept — there
 * is no sampler; use `ignore` for health checks and metrics endpoints.
 */

const REQUEST_STATE = Symbol.for("autter.runtime.request");
const BOUND = Symbol.for("autter.runtime.bound");

type ExceptionCapturer = (error: unknown, attributes?: Attributes) => void;
let capturer: ExceptionCapturer = () => {};
/** @internal server.ts registers the module-level captureException here. */
export function setRequestExceptionCapturer(fn: ExceptionCapturer): void {
	capturer = fn;
}
type SpanAnnotator = (attributes: Attributes) => void;
let annotator: SpanAnnotator = () => {};
/** @internal server.ts registers a redacting "set these on the active span" here. */
export function setRequestSpanAnnotator(fn: SpanAnnotator): void {
	annotator = fn;
}

export interface AutterRequestsOptions {
	/** Path globs never summarised: `*` = one segment, `**` = any depth. */
	ignore?: string[];
	/** Request id header to honour and echo. Default "x-request-id". */
	requestIdHeader?: string;
	/** Honour an inbound request id that matches `^[\w.-]{8,128}$`. Default true. */
	trustRequestId?: boolean;
	/**
	 * Say in each summary which visitor sent the request (a keyed hash, never
	 * the address), whether the app had no route for it, and whether it was a
	 * sign-in attempt, so Autter can tell you when somebody attacks your app.
	 * `AUTTER_ATTACK_DETECTION=off` turns it off without a code change. Default false.
	 */
	attackDetection?: boolean | AttackDetectionOptions<IncomingMessage>;
}

export interface AutterErrorResponseOptions {
	/**
	 * Report the error as an exception. Default: errors with status ≥ 500,
	 * RuntimeErrors and any error with a valid code (expected ones included —
	 * they are recorded but never open incidents).
	 */
	capture?: boolean | ((error: unknown) => boolean);
	/** Header the request id is read from when no request summary is active. */
	requestIdHeader?: string;
}

export interface RuntimeRequestOptions {
	/** Summary name suffix (default: the route). Name = `METHOD name`. */
	name?: string;
	/** Route template for `http.route` (default: pathname with ids → `:id`). */
	route?: string;
	requestIdHeader?: string;
	trustRequestId?: boolean;
	ignore?: string[];
	/** Receives the log flush promise after the response (serverless `waitUntil`). */
	waitUntil?: (promise: Promise<unknown>) => void;
	/**
	 * Report thrown errors (default true): `false`, or a predicate per error.
	 * An error it turns down is rethrown untouched and does not fail the
	 * summary (Next.js `redirect()` / `notFound()` signals).
	 */
	capture?: boolean | ((error: unknown) => boolean);
	/**
	 * Answer a thrown error with `toClientError` JSON and the error's own
	 * 4xx/5xx status (else 500) instead of rethrowing it, so a thrown 4xx is
	 * recorded with its stack and still answered as a 4xx. Default false.
	 */
	errorResponse?: boolean | ((error: unknown) => boolean);
	/**
	 * As in `autterRequests()`. A fetch `Request` has no address, so it needs
	 * `clientAddress`: `{ clientAddress: (r) => r.headers.get("x-real-ip") }`,
	 * with a header your host always overwrites. Default false.
	 */
	attackDetection?: boolean | AttackDetectionOptions<Request>;
	/** @internal The framework calls the handler only for a route it matched (Next.js), so a 404 is the app's answer. */
	routeMatched?: boolean;
}

function decide(rule: boolean | ((error: unknown) => boolean) | undefined, error: unknown, fallback: boolean): boolean {
	if (rule === undefined) return fallback;
	if (typeof rule !== "function") return rule;
	try {
		return rule(error) === true;
	} catch {
		return false;
	}
}

/** Express (4/5) assigns routing state onto the core request object; a
 * matched handler leaves the route template on `req.route.path` and the
 * mount prefix on `req.baseUrl`. */
interface ExpressRequestProps {
	baseUrl?: unknown;
	route?: { path?: unknown };
}

/**
 * Route template of a finished Express request ("/api/users/:id"), or null
 * when no route matched (404s, static files) or the server isn't Express.
 * Only meaningful at response end — Express fills `req.route` during routing.
 */
export function expressRouteOf(req: unknown): string | null {
	const props = req as ExpressRequestProps | null | undefined;
	const path = props?.route?.path;
	if (typeof path !== "string" || path === "") return null;
	const base = typeof props?.baseUrl === "string" ? props.baseUrl : "";
	const route = base + path;
	return route.startsWith("/") ? route : null;
}

function defaultShouldCapture(error: unknown): boolean {
	return (
		error instanceof RuntimeError ||
		errorCodeOf(error) !== undefined ||
		responseStatusOf(error) >= 500
	);
}

/**
 * Run `fn` with the request's HTTP server span active, when the HTTP
 * instrumentation created one that is still recording. An error that reaches
 * a framework boundary then lands on the request span itself — the span
 * whose 5xx status would otherwise become a stackless `HttpServerError` —
 * even when a child span (an Express/Fastify/Koa instrumentation layer, a
 * Next.js render span) is the active one.
 */
function onRequestSpan(fn: () => void): void {
	const active = context.active();
	const metadata = getRPCMetadata(active);
	const span = metadata?.type === RPCType.HTTP ? metadata.span : undefined;
	if (!span || !span.isRecording() || trace.getSpan(active) === span) {
		fn();
		return;
	}
	context.with(trace.setSpan(active, span), fn);
}

/** @internal Report an error that reached a request boundary: once (errors
 * already captured are skipped), on the request span, inside the request's
 * summary. `rule` defaults to status ≥ 500, RuntimeErrors and coded errors. */
export function captureAtBoundary(
	error: unknown,
	state: OperationState | undefined,
	rule: boolean | ((error: unknown) => boolean) | undefined = undefined,
	attributes?: Attributes,
): void {
	let wanted: boolean;
	try {
		wanted =
			typeof rule === "function"
				? rule(error)
				: rule === undefined
					? defaultShouldCapture(error)
					: rule;
	} catch {
		wanted = false;
	}
	if (!wanted) return;
	if (isCaptured(error)) return;
	markCaptured(error);
	try {
		const run = () => onRequestSpan(() => capturer(error, attributes));
		if (state && !state.sealed) local.run(state, run);
		else run();
	} catch {
		/* capture never breaks the response */
	}
}

/**
 * @internal The request the running code belongs to, as error span
 * attributes (`autter.request.id`, `http.route`, `http.request.method`),
 * even after its response finished: a floating promise that rejects later
 * still runs in the request's async context, but its summary is sealed
 * (`currentOperation()` is empty) and its HTTP span has ended, so an error
 * reported then gets a span of its own that would otherwise carry neither.
 * Read from the request summary (autterRequests) and the HTTP server span
 * in the active context. Never throws; undefined when there is no request.
 */
export function requestScopeAttributes(): Attributes | undefined {
	try {
		const out: Attributes = {};
		const state = local.getStore();
		const active = context.active();
		const metadata = getRPCMetadata(active);
		const http = metadata?.type === RPCType.HTTP ? metadata : undefined;
		const spanAttributes = (http?.span as unknown as { attributes?: Attributes } | undefined)
			?.attributes;
		const req = state?.req as (IncomingMessage & { originalUrl?: string }) | undefined;
		const nodeRequest = !!req && typeof req === "object" && typeof req.url === "string" && req.url.startsWith("/");
		const requestId = state?.requestId ?? spanAttributes?.["autter.request.id"];
		if (typeof requestId === "string" && requestId) out["autter.request.id"] = requestId;
		const route =
			http?.route ??
			spanAttributes?.["http.route"] ??
			(nodeRequest ? (expressRouteOf(req) ?? normalizeRoutePath(pathOf(req))) : undefined);
		if (typeof route === "string" && route) out["http.route"] = route;
		const method =
			(nodeRequest ? req.method : undefined) ??
			spanAttributes?.["http.request.method"] ??
			spanAttributes?.["http.method"];
		if (typeof method === "string" && method) out["http.request.method"] = method.toUpperCase();
		return Object.keys(out).length > 0 ? out : undefined;
	} catch {
		return undefined;
	}
}

/** @internal The request summary state Autter attached to a Node request. */
export function requestStateOf(req: unknown): OperationState | undefined {
	if (!req || typeof req !== "object") return undefined;
	return (req as Record<symbol, OperationState | undefined>)[REQUEST_STATE];
}

/**
 * Report an error that reached a request boundary — a framework error hook,
 * an exception filter, Next.js `onRequestError`. Unlike `captureException`
 * it reports each error once (an error a handler or another hook already
 * captured is skipped), and it records the exception, with its stack, on the
 * request's HTTP server span even when a child span is active, so the failed
 * request and its exception stay one issue. When the error was already
 * captured (e.g. by `withRuntimeRequest`), `attributes` still go on the
 * request span, without a second exception.
 */
export function captureRequestError(error: unknown, attributes?: Attributes): void {
	if (isCaptured(error)) {
		if (!attributes) return;
		try {
			onRequestSpan(() => annotator(attributes));
		} catch {
			/* annotation never breaks the response */
		}
		return;
	}
	captureAtBoundary(error, currentOperation(), true, attributes);
}

/**
 * Re-enter the request's async context in every listener registered on
 * `emitter` from now on. Body parsers read the request stream from socket
 * callbacks, which would otherwise lose the AsyncLocalStorage store.
 */
function bindEmitter(emitter: unknown, state: OperationState): void {
	const target = emitter as Record<string | symbol, unknown> | null;
	if (!target || typeof target !== "object" || target[BOUND]) return;
	target[BOUND] = true;
	const wrappers = new WeakMap<object, (...args: unknown[]) => unknown>();
	const wrap = (listener: unknown) => {
		if (typeof listener !== "function") return listener;
		let wrapped = wrappers.get(listener);
		if (!wrapped) {
			wrapped = function (this: unknown, ...args: unknown[]) {
				return local.run(state, () =>
					(listener as (...a: unknown[]) => unknown).apply(this, args),
				);
			};
			wrappers.set(listener, wrapped);
		}
		return wrapped;
	};
	for (const method of [
		"on",
		"addListener",
		"prependListener",
		"once",
		"prependOnceListener",
	]) {
		const original = target[method];
		if (typeof original !== "function") continue;
		target[method] = function (this: unknown, event: unknown, listener: unknown) {
			return (original as (...a: unknown[]) => unknown).call(this, event, wrap(listener));
		};
	}
	for (const method of ["removeListener", "off"]) {
		const original = target[method];
		if (typeof original !== "function") continue;
		target[method] = function (this: unknown, event: unknown, listener: unknown) {
			const wrapped =
				typeof listener === "function" ? (wrappers.get(listener) ?? listener) : listener;
			return (original as (...a: unknown[]) => unknown).call(this, event, wrapped);
		};
	}
}

/** Append the request id header to Access-Control-Expose-Headers when the
 * response carries CORS headers, so cross-origin browsers can read it. */
function exposeHeaderValue(current: unknown, header: string): string | null {
	const text = Array.isArray(current) ? current.join(", ") : String(current ?? "");
	const names = text
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
	if (names.includes("*") || names.includes(header)) return null;
	return names.length ? `${text}, ${header}` : header;
}

function exposeOnCors(res: ServerResponse, header: string): void {
	const original = res.writeHead;
	res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
		try {
			const inline = args
				.slice(1)
				.find(
					(arg): arg is Record<string, unknown> =>
						!!arg && typeof arg === "object" && !Array.isArray(arg),
				);
			const inlineKey = (name: string) =>
				inline ? Object.keys(inline).find((key) => key.toLowerCase() === name) : undefined;
			const cors =
				res.getHeader("access-control-allow-origin") !== undefined ||
				inlineKey("access-control-allow-origin") !== undefined;
			if (cors) {
				const key = inlineKey("access-control-expose-headers");
				const value = exposeHeaderValue(
					key && inline ? inline[key] : res.getHeader("access-control-expose-headers"),
					header,
				);
				if (value && key && inline) inline[key] = value;
				else if (value) res.setHeader("access-control-expose-headers", value);
			}
		} catch {
			/* never block the response */
		}
		return (original as (...a: unknown[]) => ServerResponse).apply(this, args);
	} as ServerResponse["writeHead"];
}

function pathOf(req: IncomingMessage): string {
	const raw =
		(req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "/";
	return raw.split(/[?#]/)[0] || "/";
}

function finishRequest(
	state: OperationState,
	input: {
		method: string;
		route: string;
		name?: string;
		status: number;
		aborted: boolean;
		span?: SpanContext;
		/** See attack-detection.ts. */
		attack: Record<string, string | boolean>;
	},
): void {
	if (state.sealed) return;
	state.name = (input.name ?? `${input.method} ${input.route}`).slice(0, 200);
	state.outcome = requestOutcome({
		...(state.explicitOutcome ? { explicit: state.outcome } : {}),
		...(state.error !== undefined ? { error: state.error } : {}),
		...(state.errorThrown ? { thrown: true } : {}),
		status: input.status,
		aborted: input.aborted,
		...(state.degraded ? { degraded: true } : {}),
	});
	const span = trace.getActiveSpan();
	if (span?.isRecording()) span.setAttribute("autter.operation.outcome", state.outcome);
	if (input.span) {
		const remote = trace.wrapSpanContext(input.span);
		context.with(trace.setSpan(context.active(), remote), () =>
			reportExplicitFailure(state),
		);
	} else reportExplicitFailure(state);
	emitSummary(state, {
		http: {
			"http.request.method": input.method,
			"http.route": input.route,
			"http.response.status_code": input.status,
			"autter.request.aborted": input.aborted,
			...input.attack,
		},
		...(input.span ? { span: input.span } : {}),
	});
}

/** Start a request summary for a Node request/response pair. */
function beginNodeRequest(
	req: IncomingMessage,
	res: ServerResponse,
	options: AutterRequestsOptions,
	attackSignals: ReturnType<typeof nodeAttackSignals>,
): OperationState {
	const header = (options.requestIdHeader ?? DEFAULT_REQUEST_ID_HEADER).toLowerCase();
	const requestId = resolveRequestId(
		options.trustRequestId === false ? undefined : req.headers[header],
	);
	const method = (req.method ?? "GET").toUpperCase();
	const path = pathOf(req);
	const attack = attackSignals(req);
	const state = createRequestState({
		name: `${method} ${normalizeRoutePath(path)}`,
		requestId,
		req,
		res,
	});
	state.input = nodeInput(req);
	(req as unknown as Record<symbol, unknown>)[REQUEST_STATE] = state;
	try {
		if (!res.headersSent) res.setHeader(header, requestId);
		exposeOnCors(res, header);
	} catch {
		/* headers already sent */
	}
	const span = trace.getActiveSpan();
	if (span?.isRecording())
		span.setAttributes({
			"autter.request.id": requestId,
			"autter.operation.kind": "request",
		});
	const spanContext = span?.spanContext();
	bindEmitter(req, state);
	bindEmitter(res, state);
	let finished = false;
	const done = () => {
		if (state.sealed) return;
		const route = expressRouteOf(req);
		finishRequest(state, {
			method,
			route: route ?? normalizeRoutePath(path),
			status: res.statusCode,
			aborted: !finished,
			attack: attack(res.statusCode, route),
			...(spanContext ? { span: spanContext } : {}),
		});
	};
	res.once("finish", () => {
		finished = true;
		done();
	});
	res.once("close", done);
	return state;
}

/**
 * Express / Connect middleware. Mount it early (before routers; after body
 * parsers is fine too):
 *
 *   app.use(autterRequests({ ignore: ["/healthz", "/metrics"] }));
 *
 * Echoes the request id in the response (`x-request-id`), stamps it on the
 * server span and every record, and emits the summary on finish/close.
 */
export function autterRequests(options: AutterRequestsOptions = {}) {
	const ignored = compileIgnore(options.ignore);
	const attackSignals = nodeAttackSignals(options.attackDetection);
	return function autterRequestsMiddleware(
		req: IncomingMessage,
		res: ServerResponse,
		next: (error?: unknown) => void,
	): void {
		if ((req as unknown as Record<symbol, unknown>)[REQUEST_STATE] || ignored(pathOf(req))) {
			next();
			return;
		}
		const state = beginNodeRequest(req, res, options, attackSignals);
		local.run(state, () => {
			const denied = gateNodeRequest(req);
			if (denied) sendDecoy(req, res, denied);
			else next();
		});
	};
}

/**
 * Express error middleware: records the error on the request summary,
 * reports it (see `capture`), and answers with
 * `{ error: { message, code?, why?, fix?, link?, requestId? } }` and the
 * error's status (default 500). Never includes `internal`, stacks or causes;
 * unstructured 5xx messages are replaced with a generic one.
 *
 *   app.use(autterErrorResponse());   // after your routes
 */
export function autterErrorResponse(options: AutterErrorResponseOptions = {}) {
	return function autterErrorResponseMiddleware(
		error: unknown,
		req: IncomingMessage,
		res: ServerResponse,
		next: (error?: unknown) => void,
	): void {
		const state = (req as unknown as Record<symbol, OperationState | undefined>)[REQUEST_STATE];
		if (state) noteOperationError(error, true, state);
		captureAtBoundary(error, state, options.capture);
		if (res.headersSent) {
			next(error);
			return;
		}
		const header = (options.requestIdHeader ?? DEFAULT_REQUEST_ID_HEADER).toLowerCase();
		const inbound = req.headers?.[header];
		const requestId =
			state?.requestId ?? (typeof inbound === "string" ? inbound.slice(0, 128) : undefined);
		res.statusCode = responseStatusOf(error);
		res.setHeader("content-type", "application/json; charset=utf-8");
		res.end(JSON.stringify(toClientError(error, requestId)));
	};
}

// ---------------------------------------------------------------------------
// Fastify (no dependency — typed structurally)
// ---------------------------------------------------------------------------

interface FastifyLikeRequest {
	ip?: string;
	url: string;
	method: string;
	raw: IncomingMessage;
	headers: Record<string, string | string[] | undefined>;
	routeOptions?: { url?: string };
	routerPath?: string;
	[key: symbol]: unknown;
}
interface FastifyLikeReply {
	raw: ServerResponse;
	statusCode: number;
	header(name: string, value: string): unknown;
	getHeader(name: string): unknown;
}
type HookDone = (error?: Error) => void;
interface FastifyLikeInstance {
	addHook(name: string, hook: (...args: never[]) => unknown): unknown;
}

const RESOURCE = Symbol.for("autter.runtime.resource");

/**
 * Fastify plugin (Fastify 4/5, no dependency on fastify itself):
 *
 *   app.register(autterFastify, { ignore: ["/healthz"] });
 *
 * Skips plugin encapsulation, so its hooks cover every route.
 */
export function autterFastify(
	fastify: FastifyLikeInstance,
	options: AutterRequestsOptions | undefined,
	done: (error?: Error) => void,
): void {
	const opts = options ?? {};
	const header = (opts.requestIdHeader ?? DEFAULT_REQUEST_ID_HEADER).toLowerCase();
	const ignored = compileIgnore(opts.ignore);
	const attackSignals = nodeAttackSignals(opts.attackDetection);
	const stateOf = (request: FastifyLikeRequest) =>
		request[REQUEST_STATE] as OperationState | undefined;
	fastify.addHook("onRequest", ((request: FastifyLikeRequest, reply: FastifyLikeReply, next: HookDone) => {
		if (ignored(request.url) || request.raw[REQUEST_STATE as never]) {
			next();
			return;
		}
		const requestId = resolveRequestId(
			opts.trustRequestId === false ? undefined : request.headers[header],
		);
		const method = String(request.method ?? "GET").toUpperCase();
		const attack = attackSignals(request.raw, request.ip);
		const state = createRequestState({
			name: `${method} ${normalizeRoutePath(request.url)}`,
			requestId,
			req: request.raw,
			res: reply.raw,
		});
		state.input = nodeInput(request.raw, request);
		request[REQUEST_STATE] = state;
		(request.raw as unknown as Record<symbol, unknown>)[REQUEST_STATE] = state;
		reply.header(header, requestId);
		const span = trace.getActiveSpan();
		if (span?.isRecording())
			span.setAttributes({
				"autter.request.id": requestId,
				"autter.operation.kind": "request",
			});
		const spanContext = span?.spanContext();
		bindEmitter(request.raw, state);
		bindEmitter(reply.raw, state);
		let finished = false;
		const finish = (aborted: boolean) => {
			if (state.sealed) return;
			const route = request.routeOptions?.url ?? request.routerPath ?? null;
			const status = reply.raw.statusCode || reply.statusCode;
			finishRequest(state, {
				method,
				route: route ?? normalizeRoutePath(request.url),
				status,
				aborted,
				attack: attack(status, route),
				...(spanContext ? { span: spanContext } : {}),
			});
		};
		reply.raw.once("finish", () => {
			finished = true;
			finish(false);
		});
		reply.raw.once("close", () => finish(!finished));
		local.run(state, () => {
			request[RESOURCE] = new AsyncResource("autter-request");
			next();
		});
	}) as never);
	// Body parsing runs from socket callbacks; re-enter before the handler.
	fastify.addHook("preHandler", ((request: FastifyLikeRequest, _reply: FastifyLikeReply, next: HookDone) => {
		const resource = request[RESOURCE] as AsyncResource | undefined;
		if (resource) resource.runInAsyncScope(() => next());
		else next();
	}) as never);
	fastify.addHook("onSend", ((request: FastifyLikeRequest, reply: FastifyLikeReply, payload: unknown, next: (error: Error | null, payload?: unknown) => void) => {
		try {
			if (stateOf(request) && reply.getHeader("access-control-allow-origin") !== undefined) {
				const value = exposeHeaderValue(reply.getHeader("access-control-expose-headers"), header);
				if (value) reply.header("access-control-expose-headers", value);
			}
		} catch {
			/* ignore */
		}
		next(null, payload);
	}) as never);
	fastify.addHook("onError", ((request: FastifyLikeRequest, _reply: FastifyLikeReply, error: unknown, next: HookDone) => {
		const state = stateOf(request);
		if (state) noteOperationError(error, true, state);
		captureAtBoundary(error, state);
		next();
	}) as never);
	done();
}
(autterFastify as unknown as Record<symbol, unknown>)[Symbol.for("skip-override")] = true;
(autterFastify as unknown as Record<symbol, unknown>)[Symbol.for("fastify.display-name")] =
	"autter-runtime";

// ---------------------------------------------------------------------------
// fetch-style handlers (Next.js route handlers, Hono on Node, Remix, …)
// ---------------------------------------------------------------------------

function withHeaders(response: Response, header: string, requestId: string): Response {
	const apply = (target: Response) => {
		target.headers.set(header, requestId);
		if (target.headers.get("access-control-allow-origin") !== null) {
			const value = exposeHeaderValue(
				target.headers.get("access-control-expose-headers") ?? "",
				header,
			);
			if (value) target.headers.set("access-control-expose-headers", value);
		}
		return target;
	};
	try {
		return apply(response);
	} catch {
		// Immutable headers (e.g. a proxied fetch() response): copy once.
		try {
			return apply(new Response(response.body, response));
		} catch {
			return response;
		}
	}
}

/**
 * Wrap a fetch-style handler `(request, ...rest) => Response` in a request
 * summary. Thrown errors are recorded and reported, then rethrown.
 *
 *   export const POST = withRuntimeRequest(handler, { name: "checkout" });
 */
export function withRuntimeRequest<A extends unknown[]>(
	handler: (request: Request, ...rest: A) => Response | Promise<Response>,
	options: RuntimeRequestOptions = {},
): (request: Request, ...rest: A) => Promise<Response> {
	const header = (options.requestIdHeader ?? DEFAULT_REQUEST_ID_HEADER).toLowerCase();
	const ignored = compileIgnore(options.ignore);
	const attackSignals = fetchAttackSignals(options.attackDetection);
	return async (request: Request, ...rest: A): Promise<Response> => {
		let pathname = "/";
		try {
			pathname = new URL(request.url, "http://localhost").pathname;
		} catch {
			/* keep "/" */
		}
		if (ignored(pathname)) return handler(request, ...rest);
		const requestId = resolveRequestId(
			options.trustRequestId === false ? undefined : request.headers.get(header),
		);
		const method = String(request.method ?? "GET").toUpperCase();
		const route = options.route ?? normalizeRoutePath(pathname);
		const state = createRequestState({
			name: `${method} ${options.name ?? route}`,
			requestId,
			req: request,
		});
		state.input = fetchInput(request);
		const span = trace.getActiveSpan();
		if (span?.isRecording())
			span.setAttributes({
				"autter.request.id": requestId,
				"autter.operation.kind": "request",
			});
		const spanContext = span?.spanContext();
		let status = 500;
		try {
			const response = await local.run(state, async () => {
				try {
					return await handler(request, ...rest);
				} catch (error) {
					if (decide(options.capture, error, true)) {
						noteOperationError(error, true, state);
						captureAtBoundary(error, state, true);
					}
					if (!decide(options.errorResponse, error, false)) throw error;
					return new Response(JSON.stringify(toClientError(error, requestId)), {
						status: responseStatusOf(error),
						headers: { "content-type": "application/json; charset=utf-8" },
					});
				}
			});
			status = response.status;
			return withHeaders(response, header, requestId);
		} finally {
			const aborted = request.signal?.aborted === true;
			finishRequest(state, {
				method,
				route,
				name: `${method} ${options.name ?? route}`,
				status,
				aborted,
				attack: attackSignals(request)(status, options.route ?? (options.routeMatched ? route : null)),
				...(spanContext ? { span: spanContext } : {}),
			});
			if (options.waitUntil) {
				try {
					options.waitUntil(flushRuntimeLogs().catch(() => {}));
				} catch {
					/* ignore */
				}
			}
		}
	};
}

// ---------------------------------------------------------------------------
// Zero-code hook mode (logging.requests: true) — EXPERIMENTAL
// ---------------------------------------------------------------------------

let hookSignals = nodeAttackSignals(undefined);
/** @internal server.ts passes `logging.attackDetection` on. */
export function setHookAttackDetection(option: AutterRequestsOptions["attackDetection"]): void {
	hookSignals = nodeAttackSignals(option);
}

/**
 * @internal Called from the HTTP instrumentation's response hook for every
 * incoming request when `logging.requests` is on. Enters the request store
 * with `enterWith`, which can bleed into later work on the same socket
 * (keep-alive / pipelining) — that is why the mode is off by default.
 */
export function startHookRequest(res: ServerResponse): void {
	const req = (res as ServerResponse & { req?: IncomingMessage }).req;
	if (!req || (req as unknown as Record<symbol, unknown>)[REQUEST_STATE]) return;
	const state = beginNodeRequest(req, res, {}, hookSignals);
	local.enterWith(state);
}
