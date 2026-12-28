import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
	trace,
	type Attributes,
	type Link,
	type SpanContext,
} from "@opentelemetry/api";
import {
	addAiUsage,
	appendInlineLog,
	boundContext,
	createCarrier,
	createInlineLogState,
	createRuntimeEvent,
	errorAttributes,
	extractCarrier,
	injectCarrier,
	isError,
	formatTraceparent,
	maxLevel,
	mergeContext,
	parseTraceparent,
	stackAttributesLast,
	toSpanAttributes,
	userContext,
	LEVEL_SEVERITY,
	type AttackDetectionOptions,
	type AiRollup,
	type AiUsageInput,
	BreadcrumbTrail,
	type InlineLogState,
	type RuntimeCarrier,
	type RuntimeEvent,
	type RuntimeLogContext,
	type RuntimeLogLevel,
	type RuntimeOperationKind,
	type RuntimeOutcome,
} from "@autter/runtime-core";
import { redactAttributes } from "./redact.js";
import type { RequestInput } from "./request-input.js";
import { sharedSlot } from "./shared.js";
import { settleFlush, type AutterFlushResult } from "./export-errors.js";
import { recordLogBreadcrumb, rememberThrownBreadcrumbs } from "./breadcrumbs.js";
import { reportDegraded, reportLoggedError, setHandledTail } from "./caught-errors.js";
import {
	consoleSink,
	fileSink,
	otlpSink,
	sinkStats,
	type CapturedException,
	type FileSinkOptions,
	type RuntimeSink,
} from "./sinks.js";

export type {
	RuntimeLogContext,
	RuntimeLogContextValue,
	RuntimeLogLevel,
	RuntimeOutcome,
	RuntimeOperationKind,
	RuntimeCarrier,
} from "@autter/runtime-core";

/** Mutable view of a record handed to enrichers before redaction/bounding. */
export interface RuntimeEnrichEvent {
	level: RuntimeLogLevel;
	message: string;
	attributes: Record<string, unknown>;
}
export interface RuntimeEnrichContext {
	/** The inbound request of a request summary (Node IncomingMessage or fetch Request). */
	req?: unknown;
	/** The response object, when the framework exposes one. */
	res?: unknown;
	operation: { id: string; name: string; kind: RuntimeOperationKind };
}
/** Adds attributes to operation/request summaries. Must be cheap; errors are ignored. */
export type RuntimeEnricher = (
	event: RuntimeEnrichEvent,
	context: RuntimeEnrichContext,
) => void;

export interface RuntimeLoggingOptions {
	/** Print records to the console (default sinks only). Default true. */
	console?: boolean;
	/** Drop plain log records below this level. Summaries are always kept. */
	minLevel?: RuntimeLogLevel;
	/**
	 * Fold debug/info messages logged inside an operation into its summary
	 * (`autter.operation.logs`, max 50) instead of emitting separate records;
	 * warn/error are folded AND emitted. Default true.
	 */
	inline?: boolean;
	/** Run on every operation/request summary before redaction. */
	enrich?: RuntimeEnricher[];
	/**
	 * Replace the default sinks (`[otlpSink(), consoleSink()]`, plus
	 * `fileSink()` when NODE_ENV=development).
	 */
	sinks?: RuntimeSink[];
	/**
	 * Local NDJSON files (`.autter/runtime/YYYY-MM-DD.jsonl`). Default: on only
	 * when NODE_ENV === "development". Ignored when `sinks` is set.
	 */
	file?: boolean | FileSinkOptions;
	/**
	 * EXPERIMENTAL zero-code request summaries for plain `node:http` servers
	 * via the HTTP instrumentation hook (initAutterServer only). Uses
	 * AsyncLocalStorage.enterWith, which can leak context across keep-alive /
	 * pipelined requests on one socket — prefer `autterRequests()`. Default false.
	 */
	requests?: boolean;
	/** Attack detection for the summaries of `requests: true`; elsewhere set it on `autterRequests()` itself. Default false. */
	attackDetection?: boolean | AttackDetectionOptions<IncomingMessage>;
}

export interface RuntimeOperation {
	readonly id: string;
	setContext(attributes: RuntimeLogContext): void;
	outcome(status: RuntimeOutcome, message?: string): void;
	step<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
}

export interface RuntimeOperationOptions {
	/**
	 * Where this work was handed over from: links parent op, request id and
	 * trace. A carrier from `runtimeContext.carrier()` (object or JSON
	 * string), or what `runtimeContext.inject()` produced: a job payload,
	 * HTTP headers, SQS `MessageAttributes` or a whole SQS message. Anything
	 * malformed is ignored (the operation starts unlinked).
	 */
	from?: RuntimeCarrier | string | object | null;
	/** Receives the log flush promise once the operation completes (serverless `waitUntil`). */
	waitUntil?: (promise: Promise<unknown>) => void;
}

/** @internal */
export interface OperationState {
	id: string;
	name: string;
	kind: RuntimeOperationKind;
	parentId?: string;
	requestId?: string;
	parentTraceId?: string;
	attributes: RuntimeLogContext;
	startedAt: number;
	outcome: RuntimeOutcome;
	explicitOutcome?: boolean;
	message?: string;
	reportingStack?: string;
	sealed?: boolean;
	steps: Array<{ name: string; status: string; durationMs: number }>;
	inline: InlineLogState;
	ai?: AiRollup;
	error?: unknown;
	errorThrown?: boolean;
	/** `runtimeContext.degraded` ran: a succeeded outcome becomes "degraded". */
	degraded?: boolean;
	req?: unknown;
	res?: unknown;
	/** What the visitor sent (injection.ts), shared with child operations. */
	input?: RequestInput;
	/** Breadcrumbs (breadcrumbs.ts): the request's trail, shared with child operations. */
	breadcrumbs?: BreadcrumbTrail;
}

/** @internal */
export interface LoggerConfig {
	endpoint: string;
	apiKey: string;
	service: string;
	environment: string;
	release?: string;
	/** The running commit (deployment.ts), sent as the `deployment.commit` resource attribute. */
	commit?: string;
	/** SDK identity for the `telemetry.distro.*` resource attributes. */
	distro?: { name: string; version: string };
	options?: RuntimeLoggingOptions;
	redact(attributes: Attributes): Attributes;
	/** Wrap an operation in a span; absent in logger-only mode. */
	run?<T>(
		name: string,
		fn: () => Promise<T>,
		attributes: Attributes,
		links?: Link[],
	): Promise<T>;
	reportOutcome(name: string, message: string, attributes: Attributes): void;
	/** Logger-only mode: record an exception thrown out of an operation. */
	captureThrown?(error: unknown): void;
}

/**
 * Logger state of the started SDK, shared by every copy of this package in
 * the process (see shared.ts): the operation store, so a request one copy
 * started is the current operation in all of them; the configuration and
 * sinks `initAutterServer` / `initAutterLogging` installed, so records from
 * any copy are exported; and test sinks from `captureRuntime()`.
 */
interface LoggerSlot {
	local: AsyncLocalStorage<OperationState>;
	config: LoggerConfig | null;
	sinks: RuntimeSink[];
	extraSinks: Set<RuntimeSink>;
}
const shared = sharedSlot<LoggerSlot>("logger", () => ({
	local: new AsyncLocalStorage<OperationState>(),
	config: null,
	sinks: [],
	extraSinks: new Set(),
}));
/** @internal */
export const local = shared.local;
const extraSinks = shared.extraSinks;
/** Console output when nothing is configured: per copy, like 1.6.0. */
let fallbackConsole: RuntimeSink | null = null;

function redact(attributes: Attributes): Attributes {
	return shared.config?.redact(attributes) ?? redactAttributes(attributes);
}
const safe = (attributes: RuntimeLogContext = {}) =>
	boundContext(attributes, redact);
const merge = (current: RuntimeLogContext, next?: RuntimeLogContext) =>
	mergeContext(current, next, redact);

function activeSinks(): RuntimeSink[] {
	if (shared.config) return extraSinks.size ? [...shared.sinks, ...extraSinks] : shared.sinks;
	if (extraSinks.size) return [...extraSinks];
	fallbackConsole ??= consoleSink();
	return [fallbackConsole];
}

function defaultSinks(next: LoggerConfig): RuntimeSink[] {
	const options = next.options ?? {};
	if (options.sinks) return [...options.sinks];
	const file =
		options.file === undefined
			? process.env.NODE_ENV === "development"
			: options.file !== false;
	return [
		...(next.apiKey ? [otlpSink()] : []),
		...(options.console !== false ? [consoleSink()] : []),
		...(file
			? [fileSink(typeof options.file === "object" ? options.file : {})]
			: []),
	];
}

/** @internal The innermost live (unsealed) operation, if any. */
export function currentOperation(): OperationState | undefined {
	const state = local.getStore();
	return state && !state.sealed ? state : undefined;
}

function operationAttributes(state?: OperationState): RuntimeLogContext {
	return state
		? {
				"autter.operation.id": state.id,
				"autter.operation.name": state.name,
				...(state.parentId
					? { "autter.operation.parent_id": state.parentId }
					: {}),
				...(state.requestId ? { "autter.request.id": state.requestId } : {}),
				...(state.parentTraceId
					? { "autter.parent_trace_id": state.parentTraceId }
					: {}),
				...state.attributes,
			}
		: {};
}
/** @internal */
export function traceAttributes(state: OperationState): Attributes {
	return toSpanAttributes(operationAttributes(state));
}

interface EmitOptions {
	/** Emit for this operation instead of the ALS one. */
	state?: OperationState | null;
	/** Trace context to stamp (summaries finished outside their context). */
	span?: SpanContext;
}

/** Sent whatever `minLevel` is, like a request summary. */
const KEPT_EVENTS = new Set<unknown>(["decoy", "rate_limit", "access_rule", "injection"]);

function emit(
	level: RuntimeLogLevel,
	message: string,
	attributes: RuntimeLogContext,
	extra: Record<string, unknown> = {},
	options: EmitOptions = {},
): void {
	const state =
		options.state !== undefined ? (options.state ?? undefined) : local.getStore();
	if (state?.sealed) return; // work continuing after completion cannot mutate the emitted operation
	const summary = extra["autter.event.type"] === "operation";
	if (!summary) recordLogBreadcrumb(level, message, attributes, state);
	if (
		!summary &&
		!KEPT_EVENTS.has(extra["autter.event.type"]) &&
		LEVEL_SEVERITY[level] < LEVEL_SEVERITY[shared.config?.options?.minLevel ?? "debug"]
	)
		return;
	if (!summary && state && shared.config?.options?.inline !== false) {
		const { "exception.stacktrace": _stack, ...inlineAttrs } = userContext(
			attributes,
			redact,
		);
		appendInlineLog(state.inline, level, message, inlineAttrs, redact);
		if (level === "debug" || level === "info") return;
	}
	const span = options.span ?? trace.getActiveSpan()?.spanContext();
	const user = merge(state?.attributes ?? {}, attributes);
	const exceptions = Object.fromEntries(
		Object.entries(user).filter(([key]) => key.startsWith("exception.")),
	);
	// Cause stacks and debug ids go last, so the bounded context keeps the
	// main stack and the caller's context whole first.
	const raw: Record<string, unknown> = stackAttributesLast({
		"autter.event.id": randomUUID(),
		...extra,
		...exceptions,
		...operationAttributes(state),
		...user,
	});
	const enrichers = shared.config?.options?.enrich;
	if (summary && state && enrichers?.length) {
		const event: RuntimeEnrichEvent = { level, message, attributes: raw };
		for (const enrich of enrichers) {
			try {
				enrich(event, {
					req: state.req,
					res: state.res,
					operation: { id: state.id, name: state.name, kind: state.kind },
				});
			} catch {
				/* enrichers never break logging */
			}
		}
	}
	const event = createRuntimeEvent({
		level,
		message: String(safe({ message }).message ?? "").slice(0, 4000),
		attributes: safe(raw as RuntimeLogContext),
		...(span ? { traceId: span.traceId, spanId: span.spanId } : {}),
	});
	for (const sink of activeSinks()) {
		try {
			sink.write(event);
		} catch {
			/* a broken sink never breaks the application */
		}
	}
}

/** @internal */
export function configureRuntimeLogger(next: LoggerConfig): void {
	shared.config = next;
	shared.sinks = defaultSinks(next);
	for (const sink of shared.sinks) {
		try {
			sink.start?.({
				endpoint: next.endpoint,
				apiKey: next.apiKey,
				service: next.service,
				environment: next.environment,
				...(next.release ? { release: next.release } : {}),
				...(next.commit ? { commit: next.commit } : {}),
				...(next.distro ? { distro: next.distro } : {}),
			});
		} catch {
			/* ignore */
		}
	}
}
/** @internal */
export function loggerConfigured(): LoggerConfig | null {
	return shared.config;
}
/** @internal Register a sink for every record regardless of configuration (testing). */
export function addRuntimeSink(sink: RuntimeSink): () => void {
	extraSinks.add(sink);
	return () => extraSinks.delete(sink);
}
/** @internal Forward a captured exception to sinks that observe them. */
export function notifyException(error: unknown, attributes: Record<string, unknown> = {}): void {
	if (!extraSinks.size && !shared.sinks.some((sink) => sink.exception)) return;
	const state = local.getStore();
	const record: CapturedException = {
		time: Date.now(),
		error,
		message: isError(error) ? error.message : String(error),
		type: isError(error) ? error.name : "Error",
		attributes: { ...attributes, ...errorAttributes(error) },
		...(state ? { operationId: state.id } : {}),
		...(state?.requestId ? { requestId: state.requestId } : {}),
	};
	for (const sink of [...shared.sinks, ...extraSinks]) {
		try {
			sink.exception?.(record);
		} catch {
			/* ignore */
		}
	}
}

export function runtimeLogStats(): { buffered: number; dropped: number } {
	return {
		buffered: shared.sinks.reduce((sum, sink) => sum + (sink.buffered?.() ?? 0), 0),
		dropped: sinkStats.dropped,
	};
}
/**
 * Push buffered log records and operation summaries out now. Never rejects:
 * a failed export (a refused key, an unreachable ingester) resolves with
 * `ok: false` and the failures, which are also printed (rate limited) and
 * passed to `onExportError`.
 */
export function flushRuntimeLogs(): Promise<AutterFlushResult> {
	return settleFlush("logs", "flush", flushRuntimeLogsOrThrow);
}
/** @internal flushRuntimeLogs that rejects on failure (flush targets, shutdown). */
export async function flushRuntimeLogsOrThrow(): Promise<void> {
	if (!shared.config) return;
	const results = await Promise.allSettled(
		shared.sinks.map((sink) => Promise.resolve().then(() => sink.flush?.())),
	);
	const failed = results.find((result) => result.status === "rejected");
	if (failed) throw (failed as PromiseRejectedResult).reason;
}
/** @internal Rejects when a sink fails to deliver; callers settle it. */
export async function shutdownRuntimeLogger(): Promise<void> {
	const active = shared.sinks;
	const results = await Promise.allSettled(
		active.map((sink) => Promise.resolve().then(() => sink.shutdown?.())),
	);
	shared.config = null;
	shared.sinks = [];
	const failed = results.find((result) => result.status === "rejected");
	if (failed) throw (failed as PromiseRejectedResult).reason;
}

/** @internal Note an error on the current operation (summary gets autter.error.*). */
export function noteOperationError(
	error: unknown,
	thrown = false,
	state: OperationState | undefined = currentOperation(),
): void {
	if (!state || state.sealed) return;
	state.error = error;
	if (thrown) state.errorThrown = true;
}

/** @internal Add one LLM call to the current operation's AI rollup. */
export function recordOperationAiUsage(usage: AiUsageInput): void {
	const state = currentOperation();
	if (state) state.ai = addAiUsage(state.ai, usage);
}

/** @internal A decoy, rate limit, access rule or injection event: kept whatever `minLevel` is. */
export function emitDecoyEvent(message: string, attributes: Record<string, unknown>): void {
	emit("warning", message, {}, attributes);
}

/** @internal The started SDK's ingest key, or "". */
export function loggerApiKey(): string {
	return shared.config?.apiKey ?? "";
}

export function createRuntimeLogger(attributes: RuntimeLogContext = {}) {
	const attrs = userContext(attributes, redact);
	return {
		debug: (message: string, extra?: RuntimeLogContext) =>
			emit("debug", message, merge(attrs, extra)),
		info: (message: string, extra?: RuntimeLogContext) =>
			emit("info", message, merge(attrs, extra)),
		warn: (message: string, extra?: RuntimeLogContext) =>
			emit("warning", message, merge(attrs, extra)),
		error: (error: unknown, extra?: RuntimeLogContext) => {
			emit(
				"error",
				isError(error) ? error.message : String(error),
				{
					...attrs,
					...extra,
					...(isError(error)
						? {
								"exception.type": error.name,
								"exception.stacktrace": error.stack ?? "",
							}
						: {}),
				},
				errorAttributes(error),
			);
			// An Error logged here is a caught error (RF-01): an occurrence too.
			if (isError(error)) reportLoggedError(error, "runtimeLogger", undefined, toSpanAttributes(merge(attrs, extra)));
		},
	};
}
export const runtimeLogger = createRuntimeLogger();

/**
 * @internal Logger-only/edge-style exception capture: one error record with
 * `exception.*`, `autter.error.*` and `autter.capture.mode = "log"`, which
 * the ingester promotes to an occurrence.
 */
export function captureExceptionAsLog(
	error: unknown,
	attributes: Record<string, unknown> = {},
	level: "error" | "warning" = "error",
): void {
	const isErr = isError(error);
	const message = isErr ? error.message : String(error);
	const stack = isErr && error.stack
		? error.stack
		: (new Error().stack
				?.split("\n")
				.filter((line, i) => i === 0 || !/captureException/.test(line))
				.join("\n") ?? "");
	if (level === "error") noteOperationError(error);
	emit(
		level,
		message,
		{
			...(attributes as RuntimeLogContext),
			"exception.type": isErr ? error.name : "Error",
			"exception.message": message,
			"exception.stacktrace": stack,
		},
		{ "autter.capture.mode": "log", ...errorAttributes(error) },
	);
}

function newState(
	name: string,
	kind: RuntimeOperationKind,
	attributes: RuntimeLogContext,
	link: {
		parentId?: string;
		requestId?: string;
		parentTraceId?: string;
		base?: RuntimeLogContext;
	},
): OperationState {
	const startedAt = Date.now();
	return {
		id: randomUUID(),
		name: String(safe({ name }).name).slice(0, 200),
		kind,
		...(link.parentId ? { parentId: link.parentId } : {}),
		...(link.requestId ? { requestId: link.requestId } : {}),
		...(link.parentTraceId ? { parentTraceId: link.parentTraceId } : {}),
		attributes: merge(link.base ?? {}, attributes),
		startedAt,
		outcome: "succeeded",
		steps: [],
		inline: createInlineLogState(startedAt),
	};
}

/** @internal Create the state for a request summary (middleware/wrappers). */
export function createRequestState(input: {
	name: string;
	requestId: string;
	req?: unknown;
	res?: unknown;
}): OperationState {
	const parent = currentOperation();
	const state = newState(input.name, "request", {}, {
		requestId: input.requestId,
		...(parent ? { parentId: parent.id } : {}),
	});
	state.req = input.req;
	state.res = input.res;
	return state;
}

function setOutcome(
	state: OperationState,
	status: RuntimeOutcome,
	message?: string,
): void {
	if (state.sealed) return;
	state.outcome = status;
	state.explicitOutcome = true;
	state.message = message;
	if (status === "failed")
		state.reportingStack =
			new Error("Operation outcome reported here").stack ?? "";
}

function operationHandle(state: OperationState): RuntimeOperation {
	return {
		id: state.id,
		setContext: (attrs) => {
			if (!state.sealed) {
				state.attributes = merge(state.attributes, attrs);
				trace.getActiveSpan()?.setAttributes(traceAttributes(state));
			}
		},
		outcome: (status, message) => setOutcome(state, status, message),
		step: async (stepName, stepFn) => {
			const started = Date.now();
			let status = "succeeded";
			try {
				return await stepFn();
			} catch (error) {
				status = "failed";
				throw error;
			} finally {
				if (!state.sealed && state.steps.length < 64)
					state.steps.push({
						name: String(safe({ name: stepName }).name).slice(0, 200),
						status,
						durationMs: Date.now() - started,
					});
			}
		},
	};
}

/** @internal Extra summary fields shared by operations and requests. */
function summaryExtra(
	state: OperationState,
	level: RuntimeLogLevel,
	http: Record<string, unknown> = {},
): Record<string, unknown> {
	const err = state.error;
	return {
		"autter.event.type": "operation",
		"autter.operation.outcome": state.outcome,
		"autter.operation.duration_ms": Date.now() - state.startedAt,
		"autter.operation.steps": state.steps,
		"autter.operation.kind": state.kind,
		"autter.operation.level": maxLevel(state.inline.level, level),
		...(state.ai ? { "autter.operation.ai": state.ai } : {}),
		...http,
		// A summary is no occurrence: no cause stacks or debug ids.
		...(err !== undefined ? errorAttributes(err, { stacks: false }) : {}),
		...(state.inline.logsTruncated
			? { "autter.operation.logs_truncated": true }
			: {}),
		...(state.inline.logs.length
			? { "autter.operation.logs": state.inline.logs }
			: {}),
	};
}

/** @internal Emit the summary of an operation or request and seal it. */
export function emitSummary(
	state: OperationState,
	options: { http?: Record<string, unknown>; span?: SpanContext } = {},
): void {
	if (state.sealed) return;
	settleDegraded(state);
	const err = state.error;
	const level: RuntimeLogLevel = state.outcome === "failed" ? "error" : "info";
	emit(
		level,
		state.message ?? `${state.name}: ${state.outcome}`,
		{
			...operationAttributes(state),
			...(isError(err)
				? {
						"exception.type": err.name,
						"exception.stacktrace": err.stack ?? "",
					}
				: {}),
		},
		summaryExtra(state, level, options.http),
		{ state, ...(options.span ? { span: options.span } : {}) },
	);
	state.sealed = true;
}

/** A deliberate fallback turns a succeeded outcome into "degraded"; an
 * explicit outcome or a failure wins. */
function settleDegraded(state: OperationState): void {
	if (state.degraded && state.outcome === "succeeded" && !state.explicitOutcome)
		state.outcome = "degraded";
}

/** @internal Outcome reported via `outcome("failed")` without an exception. */
export function reportExplicitFailure(state: OperationState): void {
	if (state.outcome === "failed" && state.explicitOutcome && !state.errorThrown)
		shared.config?.reportOutcome(state.name, state.message ?? "Operation failed", {
			...traceAttributes(state),
			"autter.outcome.stack": state.reportingStack ?? "",
		});
}

interface StartInternal {
	/** fork(): link to this operation even when it has already sealed. */
	forkParent?: OperationState;
}

function startOperation<T>(
	name: string,
	fn: (operation: RuntimeOperation) => T | Promise<T>,
	attributes: RuntimeLogContext,
	options: RuntimeOperationOptions,
	internal: StartInternal = {},
): Promise<T> {
	const parent = internal.forkParent ?? local.getStore();
	const carrier = options.from ? (extractCarrier(options.from) ?? null) : null;
	const traceparent = carrier?.traceparent
		? parseTraceparent(carrier.traceparent)
		: null;
	const linked = internal.forkParent !== undefined || (parent && !parent.sealed);
	const state = newState(
		name,
		"operation",
		attributes,
		carrier
			? {
					parentId: carrier.op,
					...(carrier.req ? { requestId: carrier.req } : {}),
					...(traceparent ? { parentTraceId: traceparent.traceId } : {}),
				}
			: {
					...(linked && parent ? { parentId: parent.id, base: parent.attributes } : {}),
					...(parent?.requestId ? { requestId: parent.requestId } : {}),
				},
	);
	// Child operations and forks add to (and read) the request's breadcrumbs.
	if (linked && parent) state.breadcrumbs = parent.breadcrumbs ??= new BreadcrumbTrail();
	if (parent?.input) state.input = parent.input;
	const operation = operationHandle(state);
	const run = () =>
		local.run(state, async () => {
			let thrown: unknown;
			try {
				return await fn(operation);
			} catch (error) {
				state.outcome = "failed";
				thrown = error;
				noteOperationError(error, true, state);
				rememberThrownBreadcrumbs(error, state);
				shared.config?.captureThrown?.(error);
				throw error;
			} finally {
				settleDegraded(state);
				trace.getActiveSpan()?.setAttributes({
					...traceAttributes(state),
					"autter.operation.outcome": state.outcome,
					"autter.operation.kind": state.kind,
				});
				if (state.outcome === "failed" && !thrown)
					shared.config?.reportOutcome(
						state.name,
						state.message ?? "Operation failed",
						{
							...traceAttributes(state),
							"autter.outcome.stack": state.reportingStack ?? "",
						},
					);
				emitSummary(state);
			}
		});
	const links: Link[] = traceparent
		? [
				{
					context: {
						traceId: traceparent.traceId,
						spanId: traceparent.spanId,
						traceFlags: traceparent.sampled ? 1 : 0,
						isRemote: true,
					},
				},
			]
		: [];
	const promise = shared.config?.run
		? shared.config.run(state.name, run, traceAttributes(state), links)
		: run();
	if (!options.waitUntil) return promise;
	const waitUntil = options.waitUntil;
	return promise.finally(() => {
		try {
			waitUntil(flushRuntimeLogs().catch(() => {}));
		} catch {
			/* ignore */
		}
	});
}

/**
 * Run `fn` as a named operation: one summary record (outcome, duration,
 * steps, context, inline messages) when it ends. Nested operations link via
 * `autter.operation.parent_id`; pass `{ from: carrier }` to continue work
 * handed over through a queue or another process.
 */
export function withRuntimeOperation<T>(
	name: string,
	fn: (operation: RuntimeOperation) => T | Promise<T>,
	attributes: RuntimeLogContext = {},
	options: RuntimeOperationOptions = {},
): Promise<T> {
	return startOperation(name, fn, attributes, options);
}

/**
 * Like `runtimeContext.fork` but not awaited: errors are recorded on the
 * child operation (and its span) and never become unhandled rejections.
 */
export function runInBackground<T>(
	name: string,
	fn: (operation: RuntimeOperation) => T | Promise<T>,
): Promise<T | undefined> {
	return runtimeContext.fork(name, fn).catch(() => undefined);
}

/**
 * The current request/operation, from anywhere in its async call tree.
 * Every method is a safe no-op (or plain log) outside an operation.
 */
export const runtimeContext = {
	/** Merge attributes into the current summary's context. */
	set(attributes: RuntimeLogContext): void {
		const state = currentOperation();
		if (!state) return;
		state.attributes = merge(state.attributes, attributes);
		trace.getActiveSpan()?.setAttributes(traceAttributes(state));
	},
	/** Set the outcome explicitly (wins over status/thrown-error rules). */
	outcome(status: RuntimeOutcome, message?: string): void {
		const state = currentOperation();
		if (state) setOutcome(state, status, message);
	},
	debug(message: string, attributes?: RuntimeLogContext): void {
		runtimeLogger.debug(message, attributes);
	},
	info(message: string, attributes?: RuntimeLogContext): void {
		runtimeLogger.info(message, attributes);
	},
	warn(message: string, attributes?: RuntimeLogContext): void {
		runtimeLogger.warn(message, attributes);
	},
	/** Log an error and attach it (code/why/fix) to the current summary. */
	error(error: unknown, attributes?: RuntimeLogContext): void {
		noteOperationError(error);
		runtimeLogger.error(error, attributes);
	},
	/**
	 * The app caught `error` and chose to continue on a fallback (RF-02):
	 *
	 *   } catch (err) {
	 *     runtimeContext.degraded(err, "pricing service down, using cached prices");
	 *   }
	 *
	 * Recorded as an occurrence at `warning` severity, marked
	 * `autter.handling = "deliberate"` with the reason (grouped by its code
	 * when the error has one), never an incident. The current request or
	 * operation ends "degraded" unless it failed or set its outcome.
	 */
	degraded(error: unknown, reason: string, attributes?: RuntimeLogContext): void {
		try {
			const state = currentOperation();
			if (state) {
				state.degraded = true;
				noteOperationError(error, false, state);
				appendInlineLog(state.inline, "warning", `degraded: ${String(reason)}`, undefined, redact);
			}
			reportDegraded(error, reason, toSpanAttributes(userContext(attributes, redact)));
		} catch {
			/* reporting never breaks the fallback */
		}
	},
	/** Current operation id. */
	get id(): string | undefined {
		return local.getStore()?.id;
	},
	/** Current request id (inherited by child operations and forks). */
	get requestId(): string | undefined {
		return local.getStore()?.requestId;
	},
	/**
	 * Run `fn` as a child operation whose parent link is captured NOW, so it
	 * still links after the parent has finished (background work).
	 */
	fork<T>(
		name: string,
		fn: (operation: RuntimeOperation) => T | Promise<T>,
	): Promise<T> {
		const parent = local.getStore();
		return startOperation(name, fn, {}, {}, parent ? { forkParent: parent } : {});
	},
	/** Serialisable link for queue payloads: `{ v: 1, op, req?, traceparent? }`. */
	carrier(): RuntimeCarrier | undefined {
		const state = local.getStore();
		if (!state) return undefined;
		const span = trace.getActiveSpan()?.spanContext();
		const traceparent = span
			? formatTraceparent(span.traceId, span.spanId, (span.traceFlags & 1) === 1)
			: undefined;
		return createCarrier({
			op: state.id,
			...(state.requestId ? { req: state.requestId } : {}),
			...(traceparent ? { traceparent } : {}),
		});
	},
	/**
	 * A copy of `target` carrying the current operation's carrier, for work
	 * handed to a queue or another process:
	 *
	 *   queue.add("resize", runtimeContext.inject(data));             // payload: data.autter
	 *   fetch(url, { headers: runtimeContext.inject(headers, "headers") });
	 *   MessageAttributes: runtimeContext.inject({}, "sqs"),
	 *
	 * The consumer passes what it received as `withRuntimeOperation(name, fn,
	 * {}, { from })`. Only `{ v: 1, op, req?, traceparent? }` is added, never
	 * attributes or user context. Never mutates `target`; outside an
	 * operation (or when `target` cannot hold it) returns `target` itself,
	 * unchanged. Never throws.
	 */
	// The format is spelled out (not `CarrierFormat`) so declarations of
	// packages that re-export runtimeContext can name the type.
	inject<T>(target: T, format: "payload" | "headers" | "sqs" = "payload"): T {
		try {
			const carrier = runtimeContext.carrier();
			return carrier ? injectCarrier(target, carrier, format) : target;
		} catch {
			return target;
		}
	},
};
export type RuntimeContextHandle = typeof runtimeContext;

// Counts the burst limit left out that no sent record carried (caught-errors.ts).
setHandledTail((type, dropped) =>
	emit(
		"warning",
		`${dropped} caught ${type} error(s) left out by the burst limit`,
		{ "autter.caught.dropped": dropped, "autter.caught.type": type },
		{},
		{ state: null },
	),
);
export type { RuntimeEvent };
