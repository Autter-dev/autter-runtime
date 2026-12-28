import { errorMonitor } from "node:events";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ServerResponse, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import {
	context,
	trace,
	SpanKind,
	SpanStatusCode,
	TraceFlags,
	type Attributes,
	type Context,
	type Link,
	type Span,
	type Tracer,
} from "@opentelemetry/api";
import { getRPCMetadata, RPCType } from "@opentelemetry/core";
import {
	AggregationTemporalityPreference,
	OTLPMetricExporter,
} from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { AggregationType, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
	BatchSpanProcessor,
	ParentBasedSampler,
	TraceIdRatioBasedSampler,
	AlwaysOnSampler,
	BasicTracerProvider,
	SamplingDecision,
	type ReadableSpan,
	type Sampler,
	type SamplingResult,
	type Span as SdkSpan,
	type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
	ATTR_SERVICE_NAME,
	ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import {
	CountingExporter,
	installAutterAutoFlush,
	isDebugEnabled,
	debugLog,
	registerFlushTarget,
	telemetryStats,
	unregisterFlushTargets,
	type AutoFlushHandle,
	setDebugMode,
	type FlushTarget,
} from "./lifecycle.js";
import {
	makeRedactor,
	redactAttributes,
	type RedactOptions,
	type Redactor,
} from "./redact.js";
import { RedactingMetricExporter, RedactingSpanExporter } from "./redact-exporter.js";
import { clientIpHasher, type HashClientIpOption } from "./client-ip.js";
import { authHeaders, resolveIngestKey, warnKeyKind, warnMissingKey } from "./ingest-auth.js";
import { IngestMetricExporter, IngestSpanExporter } from "./ingest-exporters.js";
import { makeUrlQueryPolicy } from "./url-query.js";
import { startMemoryMetrics } from "./memory.js";
import { detectCommit, ENVIRONMENT_ATTRIBUTE, resolveDeploymentIdentity } from "./deployment.js";
import { resolveIngestEndpoint } from "./endpoint.js";
import {
	configureExportErrors,
	exportErrorMark,
	reportUnexplained,
	GuardedMetricExporter,
	GuardedSpanExporter,
	reportExportError,
	reportSdkProblem,
	resetExportErrors,
	settleFlush,
	type AutterExportError,
	type AutterExportErrorHandler,
	type AutterExportSignal,
	type AutterFlushResult,
} from "./export-errors.js";
import {
	configureRuntimeLogger,
	currentOperation,
	flushRuntimeLogsOrThrow,
	noteOperationError,
	notifyException,
	recordOperationAiUsage,
	shutdownRuntimeLogger,
	type RuntimeLoggingOptions,
} from "./logger.js";
import {
	expressRouteOf,
	markCaptured,
	requestScopeAttributes,
	setRequestExceptionCapturer,
	setRequestSpanAnnotator,
	setHookAttackDetection,
	startHookRequest,
} from "./requests.js";
import {
	createErrorFilter,
	errorAttributes,
	errorInternal,
	fingerprintEventAttributes,
	isError,
	DROP_ATTRIBUTES_ENV,
	dropAttributesFromEnv,
	KEEP_IDENTIFYING_ATTRIBUTES_ENV,
	keepIdentifyingFromEnv,
	makeIdentifyingAttributeFilter,
	splitFingerprint,
	type CaptureLoggedErrorsOption,
	type IgnoreErrorPattern,
	type KeepIdentifyingAttributes,
} from "@autter/runtime-core";
import {
	setHandledCapture,
	startLoggedErrorCapture,
	stopLoggedErrorCapture,
	type HandledCapture,
	type HandledSeverity,
} from "./caught-errors.js";
import { configureCompatCheck, noteCompatFeature, SDK_IDENTITY } from "./compat.js";
import {
	LLM_CACHE_TOKENS_FEATURE,
	USAGE_CONVENTION,
	USAGE_CONVENTION_ATTR,
	usageContractAttributes,
	type NormalizedUsage,
} from "./llm-usage.js";
import {
	installUnhandledRejectionCapture,
	recordedAsRejection,
} from "./unhandled-rejections.js";
import { breadcrumbEventAttributes } from "./breadcrumbs.js";
import { installExpressErrorCapture, watchExpressResponse } from "./express-errors.js";
import { sharedSlot } from "./shared.js";
import { RouteLabelSampler } from "./route-label.js";
import {
	DEFAULT_SLOW_TRACES_PER_MINUTE,
	durationMsOf,
	isLlmSpan,
	isLocalRoot,
	LlmContentExporter,
	LlmContentPolicy,
	requestKeyOf,
	RETENTION_REASON_ATTR,
	SlowPolicy,
	spanIndicatesError,
	type LlmContentMode,
	type RetentionReason,
} from "./tail-sampling.js";

/**
 * The started tracker, shared by every copy of this package in the process
 * (see shared.ts), so `captureException`, `withLlmCall`, … in a copy that was
 * never initialised (a Next.js route bundle) report through the copy that
 * was (`instrumentation.ts`).
 */
interface ServerSlot {
	/** The initAutterServer handle while it runs. */
	active: AutterServer | null;
	/** Always-on provider shared by error, LLM, and process spans — set while
	 * a server is active so withLlmCall/withProcessSpan bypass head sampling. */
	alwaysOnProvider: Pick<BasicTracerProvider, "getTracer" | "forceFlush"> | null;
	/** Compiled attribute redactor — defaults until initAutterServer applies
	 * its own configuration. Used by every capture path including LLM
	 * attributes. */
	redactor: Redactor;
	/** Set by initAutterLogging: exception capture without NodeSDK. */
	loggerOnlyCapture: ((error: unknown, attributes?: Attributes) => void) | null;
	/** Handled errors (caught, degraded) of the initAutterServer tracker. */
	handled: HandledCapture | null;
	/** Set by initAutterLogging: handled errors without NodeSDK. */
	loggerOnlyHandled: HandledCapture | null;
	/** `logging.requests: true` — zero-code request summaries (experimental). */
	hookRequests: boolean;
	/** `captureExpressErrors` of the running tracker. */
	expressErrors?: boolean;
}
const S = sharedSlot<ServerSlot>("server", () => ({
	active: null,
	alwaysOnProvider: null,
	redactor: makeRedactor(true),
	loggerOnlyCapture: null,
	handled: null,
	loggerOnlyHandled: null,
	hookRequests: false,
}));

/**
 * Curated OpenTelemetry setup for Autter Runtime — deliberately NOT the
 * auto-instrumentation metapackage. Default data-volume policy:
 *
 *   errors / captured exceptions : 100%  (dedicated always-on error tracer)
 *   traces containing an error   : 100%  (tail retention — the full trace is
 *                                         exported when any of its spans
 *                                         errors, so a retained error keeps
 *                                         the trace that explains it)
 *   named process spans          : 100%  (withProcessSpan, always-on tracer)
 *   LLM / GenAI call spans       : 100%  (withLlmCall/trackLlmCall/
 *                                         instrumentLlmClient + an LLM-aware
 *                                         sampler that keeps GenAI/Vercel-AI
 *                                         spans — cost tracking needs every
 *                                         call)
 *   successful traces            : 1%    (head sampling, configurable)
 *   request metrics              : aggregated every 60 s, keyed by route
 *                                  template (Express and Next.js routes
 *                                  detected out of the box — see
 *                                  captureRequestRoute, route-label.ts)
 *   operation / request summaries: 100%  (withRuntimeOperation,
 *                                         autterRequests, … — one wide
 *                                         record per unit of work, never
 *                                         sampled)
 *   logs                         : runtimeLogger / runtimeContext records
 *                                  (debug/info folded into the current
 *                                  operation's summary; minLevel applies)
 *
 * Exports OTLP/HTTP JSON to the Autter ingester (`/v1/traces`,
 * `/v1/metrics`, `/v1/logs`) with the ingest key as a bearer header.
 */

export interface AutterServerOptions {
	/** Structured logs and completed operation summaries. */
	logging?: RuntimeLoggingOptions;
	/**
	 * Private ingest key (autter_rt_…). Default: AUTTER_RUNTIME_KEY. Without
	 * one nothing is sent and one warning says so at startup.
	 */
	apiKey?: string;
	/** Ingester base URL. Default: AUTTER_ENDPOINT, then AUTTER_RUNTIME_ENDPOINT, then https://otlp.autter.dev (never OTEL_EXPORTER_OTLP_ENDPOINT). */
	endpoint?: string;
	service: string;
	/** Stable for this process lifetime; use an ECS task/container ID or pod UID plus restart count to correlate platform events. */
	instanceId?: string;
	/**
	 * Default: NODE_ENV; else `test` when a test runner is detected (Jest,
	 * Vitest, `node --test`); else `production`.
	 */
	environment?: string;
	/**
	 * e.g. a git SHA. Maps to service.version / release. Default:
	 * AUTTER_RELEASE, else the commit read from the platform's commit
	 * variable (GIT_SHA, VERCEL_GIT_COMMIT_SHA, GITHUB_SHA, ...: see
	 * COMMIT_ENV_VARS in deployment.ts). `false`, or AUTTER_DETECT_RELEASE=false,
	 * reports no release. The detected commit is also sent as
	 * `deployment.commit` whatever the release.
	 */
	release?: string | false;
	/** Head-sampling ratio for regular traces. Default 0.01 (1%). */
	traceSampleRate?: number;
	/**
	 * Share of captured errors reported, 0..1 (default 1: all). Applies to
	 * `captureException`, error-severity `captureMessage` and `reportOutcome`.
	 * Never samples out a fatal message, a crash (uncaught exception) or an
	 * unhandled rejection; warnings and info are never sampled. One thrown
	 * value is decided once, however many hooks report it. What is sampled
	 * out is not counted anywhere: for counted volume control use
	 * suppression rules in Autter (ingester 1.9.0). Not `traceSampleRate`,
	 * which samples healthy traces.
	 */
	sampleRate?: number;
	/**
	 * Errors never reported: strings match when the error's type or message
	 * contains them (case-sensitive), RegExps are tested against the type,
	 * the message and `"<type>: <message>"`. Applies to every capture path,
	 * crashes included. A request that failed still records its failed
	 * span and summary: leave those out with a suppression rule in Autter.
	 */
	ignoreErrors?: IgnoreErrorPattern[];
	/**
	 * Keep the FULL trace whenever it contains an error: an ERROR-status
	 * span (e.g. a 5xx request), a recorded exception, or a
	 * `captureException` / error-severity `captureMessage` call made inside
	 * it. Head sampling still decides what is exported for healthy traffic;
	 * erroring traces are rescued from the unsampled pool by a bounded
	 * in-process buffer — without this, errors are retained at 100% while
	 * the trace explaining them survives only `traceSampleRate` of the time.
	 * Default true.
	 */
	retainTracesOnError?: boolean;
	/**
	 * Keep the FULL local trace of a slow request, whatever head sampling
	 * decided. By default (undefined) a request is slow when its root server
	 * span takes longer than both 500 ms and its route's p95 baseline: an
	 * estimate per method + route over this process's requests, all of them,
	 * sampled or not (older ones count half every 15 minutes). While a route
	 * stays slower than its baseline (a fifth of its recent requests above
	 * it) the baseline is frozen, so a sustained regression keeps a steady
	 * sample of slow traces instead of only its first few; after an hour the
	 * baseline adopts the new latency. A positive number is a fixed threshold in ms
	 * instead; `0` or `false` turns slow-trace retention off. Kept traces are
	 * rate limited (`retainSlowTracesPerMinute`) and their spans carry
	 * `autter.retention_reason = "slow"`. Request histograms, and so p95 and
	 * endpoint regression detection, never depend on this: they count every
	 * request.
	 */
	retainTracesAboveMs?: number | false;
	/**
	 * Budget for the slow traces `retainTracesAboveMs` keeps (and for LLM
	 * spans that keep their content because they were slow), per process: at
	 * most this many a minute, in bursts of up to 20, and any one route (or
	 * model) at most a sixth of it. `0` keeps none. Default 60.
	 */
	retainSlowTracesPerMinute?: number;
	/** Metric export interval. Default 60_000 ms. */
	metricIntervalMs?: number;
	/** Collect RSS, heap, limit, and GC signals per process instance. Default true. */
	memoryMetrics?: boolean;
	/**
	 * Capture crashing exceptions via process.uncaughtExceptionMonitor, and
	 * unhandled promise rejections (see `captureUnhandledRejections`).
	 * Default true; false turns both off.
	 */
	captureGlobalErrors?: boolean;
	/**
	 * Errors the app caught and logged count (RF-01): an `Error` passed to
	 * `console.error`, pino, winston, bunyan or `runtimeLogger.error` becomes
	 * an occurrence at `error` severity, marked `autter.handled` /
	 * `autter.handling: "caught"`, with the log line as context
	 * (`autter.log.source`, `autter.log.message`). Log lines without an error
	 * object are untouched; an error also passed to `captureException` in
	 * the same tick is reported once; a burst limit per error type and throw
	 * site keeps ten at once, then one every ten seconds (the count left out
	 * is reported). It never fails a request on its own. `false` turns it
	 * off; an object turns single loggers off, e.g. `{ console: false }`.
	 * Default true.
	 */
	captureLoggedErrors?: CaptureLoggedErrorsOption;
	/**
	 * Record unhandled promise rejections as errors (severity "error",
	 * `autter.unhandled_rejection: true`). Never changes whether the process
	 * crashes: when Node would have crashed (the default
	 * `--unhandled-rejections=throw` mode and no other `unhandledRejection`
	 * listener), the rejection is rethrown on the next tick, so the process
	 * still exits with code 1 and the crash is recorded as fatal like any
	 * other. False restores 1.5.0 behaviour: a rejection is only seen when it
	 * crashes the process. Default true.
	 */
	captureUnhandledRejections?: boolean;
	/**
	 * Express (4 and 5): report the error behind a 5xx response with no
	 * setup. Every error a handler throws, rejects with (Express 5) or passes
	 * to `next(err)`, in any router, is noted on its request; when the
	 * response ends with a 5xx, the error is recorded on the request span
	 * with its type, message and stack, once (an error `autterErrorHandler`
	 * or `captureException` already reported is skipped). Errors answered
	 * with a 4xx are not reported here. Express's own behaviour is
	 * unchanged. Default true; false leaves Express errors to
	 * `autterErrorHandler()`.
	 */
	captureExpressErrors?: boolean;
	/**
	 * Flush all exporters when the process exits (`beforeExit`, SIGINT,
	 * SIGTERM) so a forgotten `shutdown()` doesn't silently drop buffered
	 * telemetry. If your code also handles the signal, Autter only flushes
	 * alongside it and never changes your exit path. Default true.
	 */
	autoFlush?: boolean;
	/**
	 * Called for every telemetry export or flush that fails: a refused key
	 * (`kind: "unauthorized"`, status 401), an unreachable ingester, a 5xx, …
	 * Failures never throw or reject into your app; they are also printed with
	 * `console.warn` (at most once a minute per kind) and returned by
	 * `forceFlush()`, `flushRuntimeLogs()` and `emitLlmSelftestTrace()`.
	 * Errors thrown by the callback are ignored.
	 */
	onExportError?: AutterExportErrorHandler;
	/**
	 * Mask secrets/PII before anything leaves the process — custom
	 * attributes, exception messages and stack traces, span status
	 * messages, URLs/query strings and attributes set by any
	 * instrumentation (scrubbed again at export), and structured logs:
	 * JWTs, bearer/basic credentials, Cookie/Authorization header text,
	 * `scheme://user:pass@` connection strings, vendor API keys (sk-, sk_live_,
	 * ghp_, xox*-, AIza, AKIA, …), PEM private keys, `password=`/`?token=`
	 * assignments, emails, card numbers, and anything whose attribute KEY
	 * looks sensitive (password/token/secret/cookie/authorization/session/…).
	 * `true`/undefined = defaults; pass a RedactOptions object to add your
	 * own key/value patterns; `false` disables (not recommended).
	 * Default true.
	 */
	redactAttributes?: boolean | RedactOptions;
	/**
	 * Query strings never leave the process with their values. Every span
	 * (any instrumentation, Next.js's own included) is exported with
	 * `http.target`, `http.url` and `url.full` cut at the `?`, `url.query`
	 * reduced to its parameter names (`email=[redacted]&page=[redacted]`,
	 * added when only the URL had the query) and the query dropped from span
	 * names. List parameters whose values are safe to keep in `url.query`,
	 * such as pagination or sorting: `keepQueryParams: ["page", "sort"]`
	 * (exact names; kept values are still scrubbed by `redactAttributes`).
	 * Applies even with `redactAttributes: false`. Default `[]`.
	 */
	keepQueryParams?: string[];
	/**
	 * Identifying attributes never leave the process by default: the
	 * client's IP address and port (`net.peer.ip`, `client.address`,
	 * `http.client_ip`, `network.peer.address`, …), the raw user-agent
	 * string (`http.user_agent`, `user_agent.original`), the machine's id
	 * and addresses (`host.id`, `host.ip`, `host.mac`) and the command line
	 * and its owner (`process.command_args`, `process.command`,
	 * `process.command_line`, `process.owner`, `process.executable.path`).
	 * OpenTelemetry adds them to every server span and to the resource;
	 * nothing in Autter reads them. They are dropped at export from span,
	 * event and link attributes and from the resource, whichever
	 * instrumentation set them, also with `redactAttributes: false`.
	 * `service.instance.id`, `host.name` (container and pod names; on a
	 * laptop or VM, the machine's name: drop it with `dropAttributes`),
	 * `process.pid`, `process.runtime.*`, `os.type`, `host.arch` and the
	 * coarse `user_agent.browser` / `.os` / `.device` fields are kept.
	 *
	 * `true` keeps all of them; a list keeps those keys:
	 * `keepIdentifyingAttributes: ["host.name"]`. Default: the
	 * AUTTER_KEEP_IDENTIFYING_ATTRIBUTES environment variable (`true`, or a
	 * comma-separated list), else none. The ingester drops them as well
	 * unless it is given the same setting.
	 */
	keepIdentifyingAttributes?: KeepIdentifyingAttributes;
	/**
	 * More attribute keys to drop at export, exactly like the identifying
	 * ones (span, event and link attributes and the resource, also with
	 * `redactAttributes: false`): `dropAttributes: ["host.name"]`. A key both
	 * kept and listed here is dropped. Default: the AUTTER_DROP_ATTRIBUTES
	 * environment variable (a comma-separated list), else none.
	 */
	dropAttributes?: string[];
	/**
	 * Count distinct clients without storing their IP addresses. Off by
	 * default. When on, the client's address (first of `client.address`,
	 * `http.client_ip`, then on server spans the socket peer `net.peer.ip` /
	 * `network.peer.address` / `net.sock.peer.addr`, which behind a proxy is
	 * the proxy) is normalised and exported only as `client.address_hash`:
	 * HMAC-SHA256 with your secret salt, 32 hex characters. The raw address
	 * is still dropped. A hashed IP is still pseudonymous personal data in
	 * some readings of privacy law; treat the salt as a secret and use the
	 * same one in every service of the project (the Python adapter and the
	 * ingester compute the same hash from the same salt).
	 *
	 * `true` reads the salt from AUTTER_CLIENT_IP_SALT; `{ salt }` passes it.
	 * A salt shorter than 16 characters, or none, turns hashing off with a
	 * warning (never an unsalted hash). Default: AUTTER_HASH_CLIENT_IP=true,
	 * else off.
	 */
	hashClientIp?: HashClientIpOption;
	/**
	 * Verbose lifecycle logging to stderr: "exported N spans", flushes and
	 * auto-flush activity — handy while wiring the SDK up. Also enabled by
	 * the AUTTER_DEBUG=1 environment variable. Default false.
	 */
	debug?: boolean;
	/**
	 * Record LLM/GenAI spans (`gen_ai.*` semconv, Vercel AI SDK `ai.*`,
	 * OpenInference LLM / embedding spans, OpenLLMetry `llm.request.type`,
	 * `withLlmCall`) at 100% regardless of `traceSampleRate`, so every model
	 * call is tracked with tokens/cost (default true). What else those spans
	 * carry is `llmContent`.
	 */
	llmTracing?: boolean;
	/**
	 * Prompt, completion and other model input/output content on LLM and AI
	 * framework spans: Vercel AI SDK (`ai.prompt*`, `ai.response.*`,
	 * `ai.toolCall.*`), OTel GenAI (`gen_ai.input.messages` /
	 * `output.messages`, `gen_ai.prompt*` / `gen_ai.completion*`, system
	 * instructions, tool definitions and calls, retrieval query and
	 * documents, the GenAI message events), OpenInference (`input.value` /
	 * `output.value`, `llm.*_messages.*`, prompt templates,
	 * `llm.invocation_parameters`, `llm.tools.*`, `tool.parameters`,
	 * documents, embedding texts) and OpenLLMetry
	 * (`traceloop.entity.input` / `output`, `llm.request.functions.*`):
	 * - `"slow-or-failed"` (default): exported only for a call that failed,
	 *   or that was slow (within `retainSlowTracesPerMinute`): over 20 s
	 *   until its model has 50 recent calls, then over both 500 ms and the
	 *   model's p95 baseline; marked
	 *   `autter.llm.content = "error"` / `"slow"`. Every other call keeps
	 *   its model, token, cost, latency and status attributes; its content
	 *   is dropped in the process and the span marked
	 *   `autter.llm.content = "omitted"`.
	 * - `"always"`: every call keeps its content (the behaviour up to 1.11).
	 * - `"never"`: no call keeps it, failed ones included; a failed call's
	 *   status message and exception messages are replaced by `[omitted]`
	 *   (they can quote the completion), its exception type and frames stay.
	 */
	llmContent?: LlmContentMode;
	/** Extra instrumentations (e.g. `new ExpressInstrumentation()`). */
	instrumentations?: unknown[];
	/**
	 * Check once, in the background, that the ingester supports the features
	 * in use (operation logging, memory metrics, …) and print one warning per
	 * mismatch naming both versions and the fix. Never throws or delays
	 * startup. Also disabled by AUTTER_COMPAT_CHECK=0. Default true.
	 * Run `npx @autter/runtime-node doctor` for a full report.
	 */
	compatCheck?: boolean;
	/**
	 * @internal Wrapper packages (`@autter/runtime-next`) report their own
	 * name/version as the OTLP `telemetry.distro.*` resource attributes.
	 */
	distro?: { name: string; version: string };
}

export type AutterSeverity = "fatal" | "error" | "warning" | "info";

/**
 * Token usage (and optionally exact cost) of one LLM call, in the "total"
 * convention: `inputTokens` counts every prompt token, cached or not, and
 * `outputTokens` every output token, reasoning included; the cache and
 * reasoning fields are the parts of those totals that the provider bills at
 * other rates.
 */
export interface LlmUsage {
	/**
	 * All prompt tokens, including cache reads and cache writes. OpenAI's
	 * `prompt_tokens` / `input_tokens` and Gemini's `promptTokenCount` already
	 * are; for Anthropic pass `input_tokens + cache_read_input_tokens +
	 * cache_creation_input_tokens` (Bedrock: `inputTokens +
	 * cacheReadInputTokens + cacheWriteInputTokens`). A value smaller than
	 * the cache reads plus writes is taken to exclude them and added up.
	 */
	inputTokens?: number;
	/** All output tokens, including reasoning (Gemini: candidates + thoughts). */
	outputTokens?: number;
	/**
	 * Exact cost in USD, if the provider reports it. Overrides Autter's
	 * built-in per-model price estimate.
	 */
	costUsd?: number;
	/** Prompt tokens read from the provider cache (part of `inputTokens`). */
	cacheReadTokens?: number;
	/** Prompt tokens written to the provider cache (part of `inputTokens`). */
	cacheWriteTokens?: number;
	/**
	 * The part of `cacheWriteTokens` written at the provider's long TTL
	 * (Anthropic 1 h, OpenAI 12 h), billed higher than the default.
	 */
	cacheWriteLongTtlTokens?: number;
	/** Reasoning/thinking tokens (part of `outputTokens`). */
	reasoningTokens?: number;
}

export interface LlmCallInfo {
	/** Provider system: "openai", "anthropic", "google", "mistral_ai", … */
	provider: string;
	/** Requested model id, e.g. "gpt-5-mini" or "claude-sonnet-4". */
	model: string;
	/** "chat" (default), "embeddings", "text_completion", … */
	operation?: string;
	/** Opaque end-user id for per-user cost attribution — never an email. */
	userId?: string;
	sessionId?: string;
	/** Extra span attributes (kept under the gen_ai./autter.llm. families). */
	attributes?: Attributes;
}

/** Reporting surface handed to the `withLlmCall` callback. */
export interface LlmCallHandle {
	/** Report token usage / exact cost from the provider response. */
	setUsage(usage: LlmUsage): void;
	/** Exact cost in USD; without it the ingester estimates from its price table. */
	setCost(usd: number): void;
	/** Record the model the provider actually served (gen_ai.response.model). */
	setResponseModel(model: string): void;
	/** Alias of setResponseModel. */
	setModel(model: string): void;
	/** Extra span attributes reported mid-call. */
	setAttributes(attributes: Attributes): void;
}

/** A completed LLM call reported after the fact via `trackLlmCall`. */
export interface TrackedLlmCall extends LlmCallInfo, LlmUsage {
	/** Wall-clock duration of the call, if measured. */
	durationMs?: number;
	/** Pass the thrown error to record the call as failed. */
	error?: unknown;
}

export interface AutterServer {
	/**
	 * Report a handled exception. Always recorded (never sampled out).
	 * `attributes.fingerprint` (a string or up to 10 strings) groups every
	 * error that carries it into one issue (ingester 1.6.0+); it is sent as
	 * `autter.fingerprint` on the exception event, not as a span attribute.
	 */
	captureException(error: unknown, attributes?: Attributes): void;
	/**
	 * Report a warning (or info) without an exception — deprecated code
	 * paths, recoverable failures, degraded dependencies. Stored alongside
	 * errors with a lower severity so aggregations can slice one dataset.
	 */
	captureMessage(
		message: string,
		severity?: AutterSeverity,
		attributes?: Attributes,
	): void;
	/** Report a failed result from code that returned normally. Name must be stable. */
	reportOutcome(name: string, message: string, attributes?: Attributes): void;
	/**
	 * Wrap a named unit of work — a background job, queue consumer, cron
	 * tick, or DB-heavy call — in an always-recorded span. Unlike regular
	 * traces these are never head-sampled, so Autter's slow-process monitor
	 * sees accurate run counts and durations for non-HTTP work. Nested
	 * instrumented calls run inside the span's context, so slow traces show
	 * where the time went. Rethrows whatever `fn` throws.
	 */
	withProcessSpan<T>(
		name: string,
		fn: () => T | Promise<T>,
		attributes?: Attributes,
	): Promise<T>;
	/**
	 * Wrap one LLM provider call. Always recorded (never head-sampled), so
	 * Autter's LLM usage/cost dashboards and anomaly monitor see every call.
	 * Report tokens via the handle once the response arrives; cost is
	 * estimated from the model id unless `setCost(usd)` (or
	 * `setUsage({ costUsd })`) reports the exact figure. Rethrows whatever
	 * `fn` throws (failed calls are recorded with the error attached).
	 *
	 *   const reply = await autter.withLlmCall(
	 *     { provider: "openai", model: "gpt-5-mini", userId: user.id },
	 *     async (llm) => {
	 *       const res = await openai.chat.completions.create({ ... });
	 *       llm.setUsage({
	 *         inputTokens: res.usage?.prompt_tokens,
	 *         outputTokens: res.usage?.completion_tokens,
	 *       });
	 *       return res;
	 *     },
	 *   );
	 */
	withLlmCall<T>(
		info: LlmCallInfo,
		fn: (llm: LlmCallHandle) => T | Promise<T>,
	): Promise<T>;
	/**
	 * Report an already-completed LLM call — for codepaths where wrapping is
	 * awkward (queues, callbacks, batch results). Fire-and-forget.
	 */
	trackLlmCall(call: TrackedLlmCall): void;
	/**
	 * Push everything buffered (spans, metrics, logs) out now. Never rejects:
	 * resolves `{ ok: false, errors }` when an export failed (each error is
	 * also printed and passed to `onExportError`).
	 */
	forceFlush(): Promise<AutterFlushResult>;
	/**
	 * Flush and stop all exporters. Call on graceful shutdown. Never rejects:
	 * a failed final export is printed and passed to `onExportError`.
	 */
	shutdown(): Promise<void>;
}

/** Result of `emitLlmSelftestTrace()`. */
export interface LlmSelftestResult extends AutterFlushResult {
	/** Trace id of the fake call ("" when initAutterServer has not run). */
	traceId: string;
}

export type { AutterExportError, AutterExportErrorHandler, AutterFlushResult };

/**
 * Marks what the head sampler keeps `autter.retention_reason = "head"`
 * (sampler attributes are set on the span at start), so a stored span says
 * whether it is a random sample of the traffic or was kept by tail
 * retention for an error or for being slow.
 */
class HeadReasonSampler implements Sampler {
	constructor(private readonly delegate: Sampler) {}

	shouldSample(
		ctx: Context,
		traceId: string,
		spanName: string,
		spanKind: SpanKind,
		attributes: Attributes,
		links: Link[],
	): SamplingResult {
		const result = this.delegate.shouldSample(ctx, traceId, spanName, spanKind, attributes, links);
		if (result.decision !== SamplingDecision.RECORD_AND_SAMPLED) return result;
		return { ...result, attributes: { ...result.attributes, [RETENTION_REASON_ATTR]: "head" satisfies RetentionReason } };
	}

	toString(): string {
		return `HeadReason(${this.delegate.toString()})`;
	}
}

/**
 * Delegates to the regular head sampler except for LLM/GenAI spans, which
 * are always recorded: Vercel AI SDK telemetry (`ai.*` spans) and any
 * GenAI-semconv instrumentation ride the global provider, and at a 1% ratio
 * they would effectively vanish — useless for cost tracking. LLM calls are
 * low-volume and high-value; record them all.
 */
class LlmAwareSampler implements Sampler {
	constructor(private readonly delegate: Sampler) {}

	shouldSample(
		ctx: Context,
		traceId: string,
		spanName: string,
		spanKind: SpanKind,
		attributes: Attributes,
		links: Link[],
	): SamplingResult {
		if (isLlmSpan(spanName, attributes)) {
			return { decision: SamplingDecision.RECORD_AND_SAMPLED };
		}
		return this.delegate.shouldSample(
			ctx,
			traceId,
			spanName,
			spanKind,
			attributes,
			links,
		);
	}

	toString(): string {
		return `LlmAware(${this.delegate.toString()})`;
	}
}

/**
 * Upgrades NOT_RECORD decisions to RECORD so head-unsampled traces still
 * materialise in-process: their spans reach the span processors with the
 * sampled flag off (the regular batch processor ignores them) where
 * ErrorTraceRetentionProcessor can buffer them and promote the whole trace
 * to export if an error shows up. The W3C traceparent stays unsampled
 * either way, so downstream services behave exactly as before.
 */
class RecordUnsampledSampler implements Sampler {
	constructor(private readonly delegate: Sampler) {}

	shouldSample(
		ctx: Context,
		traceId: string,
		spanName: string,
		spanKind: SpanKind,
		attributes: Attributes,
		links: Link[],
	): SamplingResult {
		const result = this.delegate.shouldSample(
			ctx,
			traceId,
			spanName,
			spanKind,
			attributes,
			links,
		);
		if (result.decision === SamplingDecision.NOT_RECORD) {
			return { ...result, decision: SamplingDecision.RECORD };
		}
		return result;
	}

	toString(): string {
		return `RecordUnsampled(${this.delegate.toString()})`;
	}
}

/** A trace with more unsampled spans than this is dropped whole. */
const RETENTION_MAX_SPANS_PER_TRACE = 512;
/** Buffer budget across in-flight traces: spans, and approximate bytes. */
const RETENTION_MAX_BUFFERED_SPANS = 10_000;
const RETENTION_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
/** Eviction frees down to this share of the budget, so it runs rarely. */
const RETENTION_EVICT_TO = 0.9;
/** Traces tracked (buffering, retained or dropped): twice the span budget,
 * so a full map always holds entries without buffered spans to free. */
const RETENTION_MAX_TRACES = 2 * RETENTION_MAX_BUFFERED_SPANS;
const RETENTION_SWEEP_INTERVAL_MS = 10_000;
/** A trace no span has ended in for this long is forgotten (a root span
 * that never ends, or a retained trace's stragglers). */
const RETENTION_TRACE_IDLE_MS = 60_000;

function attributeBytes(attributes: Attributes | undefined): number {
	let bytes = 0;
	for (const [key, value] of Object.entries(attributes ?? {})) {
		bytes += key.length + 16;
		if (typeof value === "string") bytes += value.length;
		else if (Array.isArray(value)) for (const item of value) bytes += typeof item === "string" ? item.length + 8 : 8;
	}
	return bytes;
}

/** Rough in-memory size of a buffered span (strings counted once per char). */
function approxSpanBytes(span: ReadableSpan): number {
	let bytes = 300 + span.name.length + attributeBytes(span.attributes);
	for (const event of span.events ?? []) bytes += 40 + event.name.length + attributeBytes(event.attributes);
	for (const link of span.links ?? []) bytes += 60 + attributeBytes(link.attributes);
	return bytes;
}

/** Marks spans exported by tail retention rather than head sampling. The
 * ingester uses it to keep such spans out of span-fed usage rollups —
 * erroring requests are already counted by the metrics pipeline, and at
 * ~100% retention the span contribution would double-count them. */
const TAIL_RETAINED_ATTR = "autter.tail_retained";

/** The batch processor only exports spans with the sampled flag, so a
 * rescued span is re-wrapped with the flag set — which is also the truth:
 * the tail decision sampled it — and with why it was kept
 * (`autter.retention_reason`: "error" or "slow"). */
function withSampledFlag(span: ReadableSpan, reason: RetentionReason): ReadableSpan {
	const spanContext = {
		...span.spanContext(),
		traceFlags: span.spanContext().traceFlags | TraceFlags.SAMPLED,
	};
	return {
		name: span.name,
		kind: span.kind,
		spanContext: () => spanContext,
		parentSpanContext: span.parentSpanContext,
		startTime: span.startTime,
		endTime: span.endTime,
		status: span.status,
		attributes: { ...span.attributes, [TAIL_RETAINED_ATTR]: true, [RETENTION_REASON_ATTR]: reason },
		links: span.links,
		events: span.events,
		duration: span.duration,
		ended: span.ended,
		resource: span.resource,
		instrumentationScope: span.instrumentationScope,
		droppedAttributesCount: span.droppedAttributesCount,
		droppedEventsCount: span.droppedEventsCount,
		droppedLinksCount: span.droppedLinksCount,
	};
}

interface RetentionEntry {
	spans: ReadableSpan[];
	/** Approximate bytes of `spans`. */
	bytes: number;
	retained: boolean;
	/** Dropped whole (over its span cap, or evicted for the buffer budget):
	 * its later spans are not buffered and it can no longer be retained, so
	 * no partial trace is ever exported. */
	dropped: boolean;
	/** Why the trace was promoted (the first reason wins). */
	reason: RetentionReason;
	firstSeenAtMs: number;
	lastSeenAtMs: number;
}

/**
 * Tail retention for erroring and slow traces. Errors export at 100% via
 * the always-on tracer while regular traces are head-sampled at ~1% — so
 * the trace that explains a retained error, or a latency regression, would
 * almost always be gone. This processor buffers the finished-but-unsampled
 * spans of in-flight traces and promotes a whole trace to export the moment
 * it shows an error: an ERROR-status span (5xx requests included), an
 * `exception` event, or an explicit captureException /
 * captureMessage("…", "error") inside it; or when its local root server
 * span ends slow (SlowPolicy: above the route's p95 baseline and 500 ms, or
 * a fixed `retainTracesAboveMs`, within the slow-trace budget).
 *
 * Bounded by construction: a per-trace span cap, a buffer budget in spans
 * and approximate bytes, buffers dropped as soon as the local root span
 * ends healthy, and an idle sweep for traces whose root never ends. Over
 * the budget it drops the NEWEST in-flight traces, whole: the oldest ones
 * are the requests most likely to end slow, and their children (which end
 * before their root) must still be there when it does. A dropped trace is
 * remembered, so its later spans are not buffered and it is never exported
 * in part; it falls back to plain head sampling. It never blocks and never
 * grows unbounded. Errors reported after the root span has ended keep
 * their occurrence (the always-on pipe) but can no longer rescue the
 * request trace.
 */
class ErrorTraceRetentionProcessor implements SpanProcessor {
	private readonly traces = new Map<string, RetentionEntry>();
	private bufferedSpans = 0;
	private bufferedBytes = 0;
	private readonly sweeper: NodeJS.Timeout;

	constructor(
		private readonly inner: SpanProcessor,
		private readonly retainErrors = true,
		private readonly slow: SlowPolicy | null = null,
	) {
		this.sweeper = setInterval(() => this.sweep(), RETENTION_SWEEP_INTERVAL_MS);
		// Never hold the process open just to babysit the buffer.
		this.sweeper.unref?.();
	}

	onStart(_span: SdkSpan, _parentContext: Context): void {}

	onEnd(span: ReadableSpan): void {
		const ctx = span.spanContext();
		const sampled = (ctx.traceFlags & TraceFlags.SAMPLED) !== 0;
		const localRoot = isLocalRoot(span);
		// Every request's duration feeds its route's estimate, head-sampled
		// or not, so the threshold reflects all traffic.
		const slowRoot = this.slow !== null && localRoot && span.kind === SpanKind.SERVER;
		// Head-sampled spans already export through the regular processor.
		if (sampled) {
			if (slowRoot) this.slow!.consider(requestKeyOf(span.attributes), durationMsOf(span), false);
			return;
		}

		const entry = this.entryFor(ctx.traceId);
		if (entry === null) {
			if (slowRoot) this.slow!.consider(requestKeyOf(span.attributes), durationMsOf(span), false);
			return;
		}
		entry.lastSeenAtMs = Date.now();
		const open = !entry.retained && !entry.dropped;
		const failed = open && this.retainErrors && spanIndicatesError(span);
		const slow = slowRoot
			&& this.slow!.consider(requestKeyOf(span.attributes), durationMsOf(span), open && !failed);
		if (entry.retained) {
			this.forward(span, entry.reason);
		} else if (entry.dropped) {
			// Dropped whole: neither buffered nor exported.
		} else if (failed || slow) {
			this.promote(entry, failed ? "error" : "slow");
			this.forward(span, entry.reason);
		} else if (entry.spans.length >= RETENTION_MAX_SPANS_PER_TRACE) {
			this.dropWhole(entry);
		} else {
			const bytes = approxSpanBytes(span);
			entry.spans.push(span);
			entry.bytes += bytes;
			this.bufferedSpans++;
			this.bufferedBytes += bytes;
			this.evictIfOverBudget();
		}

		// The local root ended: the request is over, and an error inside it
		// would have surfaced by now. Forget a healthy or dropped trace; keep
		// retained entries so late stragglers still export (sweep cleans up).
		if (localRoot && !entry.retained) {
			this.forget(ctx.traceId);
		}
	}

	/** Promote the active trace, if any — called on captured errors. */
	retainActiveTrace(): void {
		const active = trace.getActiveSpan()?.spanContext();
		// No active trace, or a head-sampled one that exports anyway.
		if (!active || (active.traceFlags & TraceFlags.SAMPLED) !== 0) return;
		const entry = this.entryFor(active.traceId);
		if (entry === null || entry.retained || entry.dropped) return;
		this.promote(entry, "error");
	}

	forceFlush(): Promise<void> {
		return this.inner.forceFlush();
	}

	shutdown(): Promise<void> {
		clearInterval(this.sweeper);
		this.traces.clear();
		this.bufferedSpans = 0;
		this.bufferedBytes = 0;
		return this.inner.shutdown();
	}

	private entryFor(traceId: string): RetentionEntry | null {
		let entry = this.traces.get(traceId);
		if (!entry) {
			if (this.traces.size >= RETENTION_MAX_TRACES && !this.forgetOldestIdleEntry()) return null;
			const now = Date.now();
			entry = { spans: [], bytes: 0, retained: false, dropped: false, reason: "error", firstSeenAtMs: now, lastSeenAtMs: now };
			this.traces.set(traceId, entry);
		}
		return entry;
	}

	/** Frees a map slot: the oldest entry without buffered spans (a
	 * retained or dropped trace's marker, or a trace with nothing buffered). */
	private forgetOldestIdleEntry(): boolean {
		for (const [traceId, entry] of this.traces) {
			if (entry.spans.length > 0) continue;
			this.traces.delete(traceId);
			return true;
		}
		return false;
	}

	private forward(span: ReadableSpan, reason: RetentionReason): void {
		this.inner.onEnd(withSampledFlag(span, reason));
	}

	/** Export the trace from now on, and what it buffered so far. */
	private promote(entry: RetentionEntry, reason: RetentionReason): void {
		entry.retained = true;
		entry.reason = reason;
		const spans = entry.spans;
		this.release(entry);
		for (const span of spans) this.forward(span, reason);
	}

	private release(entry: RetentionEntry): void {
		this.bufferedSpans -= entry.spans.length;
		this.bufferedBytes -= entry.bytes;
		entry.spans = [];
		entry.bytes = 0;
	}

	private dropWhole(entry: RetentionEntry): void {
		this.release(entry);
		entry.dropped = true;
	}

	private forget(traceId: string): void {
		const entry = this.traces.get(traceId);
		if (!entry) return;
		this.release(entry);
		this.traces.delete(traceId);
	}

	private evictIfOverBudget(): void {
		if (this.bufferedSpans <= RETENTION_MAX_BUFFERED_SPANS && this.bufferedBytes <= RETENTION_MAX_BUFFERED_BYTES) return;
		// Newest first (the map is in first-seen order): the oldest in-flight
		// requests are the likeliest to end slow, and drop whole traces so
		// what survives stays coherent.
		const spanTarget = RETENTION_MAX_BUFFERED_SPANS * RETENTION_EVICT_TO;
		const byteTarget = RETENTION_MAX_BUFFERED_BYTES * RETENTION_EVICT_TO;
		const entries = [...this.traces.values()];
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i]!;
			if (entry.spans.length === 0) continue;
			this.dropWhole(entry);
			if (this.bufferedSpans <= spanTarget && this.bufferedBytes <= byteTarget) return;
		}
	}

	private sweep(): void {
		const cutoff = Date.now() - RETENTION_TRACE_IDLE_MS;
		for (const [traceId, entry] of this.traces) {
			if (entry.lastSeenAtMs <= cutoff) this.forget(traceId);
		}
	}
}

function llmBaseAttributes(info: LlmCallInfo): Attributes {
	return {
		"gen_ai.operation.name": info.operation ?? "chat",
		// Both keys: gen_ai.system is the pre-1.37 semconv name and what
		// most tooling still matches on.
		"gen_ai.provider.name": info.provider,
		"gen_ai.system": info.provider,
		"gen_ai.request.model": info.model,
		[USAGE_CONVENTION_ATTR]: USAGE_CONVENTION,
		...(info.userId ? { "autter.user_id": info.userId } : {}),
		...(info.sessionId ? { "autter.session_id": info.sessionId } : {}),
		// Caller-supplied extras go through redaction like every other
		// custom attribute family (prompts can contain emails/keys).
		...(info.attributes ? S.redactor(info.attributes) : {}),
	};
}

/**
 * Manual usage in the "total" convention. Callers written before the cache
 * fields were documented may pass Anthropic's uncached `input_tokens`: when
 * the input is smaller than its own cache subsets, it cannot be a total, so
 * the cache counts are added to it.
 */
function normalizeManualUsage(usage: LlmUsage): NormalizedUsage {
	const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
	const inputTokens =
		usage.inputTokens !== undefined && usage.inputTokens < cached
			? usage.inputTokens + cached
			: usage.inputTokens;
	return {
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
		...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
		...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
		...(usage.cacheWriteLongTtlTokens !== undefined
			? { cacheWriteLongTtlTokens: usage.cacheWriteLongTtlTokens }
			: {}),
		...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
		...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
	};
}

function usageAttributes(usage: LlmUsage): Attributes {
	const attrs = usageContractAttributes(normalizeManualUsage(usage));
	if (Object.keys(attrs).length) noteCompatFeature(LLM_CACHE_TOKENS_FEATURE);
	return attrs;
}

/** The operation rollup's share of one manual call (same totals as the span). */
function rollupUsage(usage: LlmUsage): LlmUsage {
	const normalized = normalizeManualUsage(usage);
	return {
		...(normalized.inputTokens !== undefined ? { inputTokens: normalized.inputTokens } : {}),
		...(normalized.outputTokens !== undefined ? { outputTokens: normalized.outputTokens } : {}),
		...(normalized.cacheReadTokens !== undefined ? { cacheReadTokens: normalized.cacheReadTokens } : {}),
		...(normalized.cacheWriteTokens !== undefined ? { cacheWriteTokens: normalized.cacheWriteTokens } : {}),
		...(normalized.costUsd !== undefined ? { costUsd: normalized.costUsd } : {}),
	};
}

async function runLlmSpan<T>(
	tracer: Tracer,
	info: LlmCallInfo,
	fn: (llm: LlmCallHandle) => T | Promise<T>,
): Promise<T> {
	const span = tracer.startSpan(`${info.operation ?? "chat"} ${info.model}`, {
		kind: SpanKind.CLIENT,
		attributes: llmBaseAttributes(info),
	});
	const usage: LlmUsage = {};
	let responseModel: string | undefined;
	const setResponseModel = (model: string) => {
		responseModel = model;
		span.setAttribute("gen_ai.response.model", model);
	};
	const handle: LlmCallHandle = {
		setUsage: (next) => {
			Object.assign(usage, next);
			// From the merged usage: a later call can add the cache counts
			// that decide how an earlier input count is read.
			span.setAttributes(usageAttributes(usage));
		},
		setCost: (usd) => {
			usage.costUsd = usd;
			span.setAttribute("autter.llm.cost_usd", usd);
		},
		setResponseModel,
		setModel: setResponseModel,
		setAttributes: (attributes) => span.setAttributes(S.redactor(attributes)),
	};
	try {
		const result = await context.with(
			trace.setSpan(context.active(), span),
			() => fn(handle),
		);
		span.setStatus({ code: SpanStatusCode.OK });
		return result;
	} catch (err) {
		recordError(span, err);
		if (isError(err)) span.setAttribute("error.type", err.name);
		throw err;
	} finally {
		span.end();
		recordOperationAiUsage({ ...rollupUsage(usage), model: responseModel ?? info.model });
	}
}

function recordLlmCall(tracer: Tracer, call: TrackedLlmCall): void {
	recordOperationAiUsage({ ...rollupUsage(call), model: call.model });
	const durationMs = Math.max(0, call.durationMs ?? 0);
	const endTime = new Date();
	const startTime = new Date(endTime.getTime() - durationMs);
	const span = tracer.startSpan(
		`${call.operation ?? "chat"} ${call.model}`,
		{
			kind: SpanKind.CLIENT,
			startTime,
			attributes: { ...llmBaseAttributes(call), ...usageAttributes(call) },
		},
	);
	if (call.error !== undefined && call.error !== null) {
		recordError(span, call.error);
		if (isError(call.error)) {
			span.setAttribute("error.type", call.error.name);
		}
	} else {
		span.setStatus({ code: SpanStatusCode.OK });
	}
	span.end(endTime);
}

async function runWithSpan<T>(
	tracer: Tracer,
	name: string,
	fn: () => T | Promise<T>,
	attributes?: Attributes,
	links?: Link[],
): Promise<T> {
	const span = tracer.startSpan(name, {
		attributes,
		...(links?.length ? { links } : {}),
	});
	try {
		const result = await context.with(
			trace.setSpan(context.active(), span),
			fn,
		);
		span.setStatus({ code: SpanStatusCode.OK });
		return result;
	} catch (err) {
		recordError(span, err);
		throw err;
	} finally {
		span.end();
	}
}

/**
 * Record a thrown value on a span with its message and stack scrubbed —
 * the redacting replacement for `span.recordException(err)` + an error
 * status. Same wire shape as OTel's recordException (an "exception" event
 * with exception.type/message/stacktrace).
 * @internal
 */
export function recordError(span: Span, err: unknown): void {
	const isErr = isError(err);
	const message = S.redactor.text(isErr ? err.message : String(err));
	// Like recordException, only real Errors get an exception event; other
	// thrown values keep just the (scrubbed) error status.
	if (isErr) {
		span.addEvent("exception", {
			"exception.type": err.name,
			"exception.message": message,
			...(err.stack
				? { "exception.stacktrace": S.redactor.text(err.stack) }
				: {}),
			...breadcrumbEventAttributes(S.redactor.text, err),
		});
	}
	span.setStatus({ code: SpanStatusCode.ERROR, message });
}

/** @internal Redact attributes with the active configuration. */
export function redactWithActive(attributes?: Attributes | null): Attributes {
	return S.redactor(attributes);
}

/**
 * HttpInstrumentation patches `http` and `https` when they are required after
 * `sdk.start()` (require-in-the-middle). A host that loaded them first never
 * gets request spans or `http.server.request.duration` until some later code happens
 * to require them: Next.js creates its server before `instrumentation.ts`
 * runs, so a Next app was instrumented only from the first request that
 * loaded its edge sandbox or a CommonJS dependency using `http`, if ever; an
 * ES module app that imports its framework before calling initAutterServer
 * is in the same place. Requiring them here applies the patch now. It wraps
 * `Server.prototype.emit`, so servers created earlier are covered too.
 */
function patchLoadedHttpModules(): void {
	try {
		const load = createRequire(join(process.cwd(), "autter-runtime-http.cjs"));
		load("http");
		load("https");
	} catch {
		/* no CommonJS loader here: nothing was loaded through it either */
	}
}

/** On an HTTP server span: this request's `http.server.duration` /
 * `http.server.request.duration` data point carries `http.route`. With the
 * resource's `autter.metrics_wired` and `autter.metrics_routes`, the ingester
 * counts such a request from the metric alone; a request without it (no
 * route known: Koa, Fastify or plain `http` without a router
 * instrumentation) is also counted from its sampled spans, which keep its
 * path. */
const METRIC_ROUTE_ATTR = "autter.metric_has_route";

/**
 * HttpInstrumentation responseHook: copy the Express route template into
 * `rpcMetadata.route` before the instrumentation snapshots attributes at
 * response close. That is the only channel through which `http.route`
 * reaches BOTH the server span and the `http.server.request.duration` histogram —
 * metric data points never carry raw URL paths (cardinality), so without a
 * route here every per-route rollup row lands on the empty route. A router
 * instrumentation supplied via `options.instrumentations` (e.g.
 * ExpressInstrumentation) wins when it has already set the route, and so
 * does a Next.js route template named while the request ran
 * (route-label.ts). The request span is then marked METRIC_ROUTE_ATTR when
 * its metric gets a route.
 */
function captureRequestRoute(
	span: Span,
	response: IncomingMessage | ServerResponse,
): void {
	// The hook also fires for outgoing client responses (IncomingMessage).
	if (!(response instanceof ServerResponse)) return;
	const rpcMetadata = getRPCMetadata(context.active());
	if (rpcMetadata?.type !== RPCType.HTTP) return;
	// After a response error the instrumentation records the metric from
	// the request-time attributes alone, without the route.
	let failed = false;
	response.on(errorMonitor, () => {
		failed = true;
	});
	const setRoute = () => {
		if (rpcMetadata.route) return;
		const route = expressRouteOf(response.req);
		if (route) rpcMetadata.route = route;
	};
	// prependListener: must run before the instrumentation's own 'close'
	// handler reads rpcMetadata and records the metric. 'finish' covers
	// completed responses, 'close' covers aborted ones; setRoute is
	// idempotent.
	response.prependListener("finish", setRoute);
	response.prependListener("close", () => {
		setRoute();
		if (rpcMetadata.route && !failed) span.setAttribute(METRIC_ROUTE_ATTR, true);
	});
	if (S.expressErrors) watchExpressResponse(span, response, () => S.expressErrors === true);
	if (S.hookRequests) startHookRequest(response);
}

/** Span attributes for a structured error: autter.error.* (and the
 * redacted, span-only `autter.error.internal`). */
function structuredErrorAttributes(error: unknown): Attributes {
	const attrs: Attributes = { ...errorAttributes(error, { causes: false }) };
	const internal = errorInternal(error);
	if (internal) {
		try {
			attrs["autter.error.internal"] = JSON.stringify(
				S.redactor(internal as Attributes),
			).slice(0, 4000);
		} catch {
			/* unserialisable internal payload */
		}
	}
	return attrs;
}

/**
 * At most this many spans per trace export. OpenTelemetry's default (512)
 * made an error storm's batch larger than the ingester's 1 MiB body limit
 * (600 captured exceptions were one 1.27 MB POST, refused whole with 413).
 * A batch that is still refused as too large is split by IngestSpanExporter.
 */
const BATCH_LIMITS = { maxExportBatchSize: 128 };

/**
 * Longest span attribute value kept (64 KiB), unless
 * OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT or OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT
 * sets one. OpenTelemetry keeps any length by default, so one span with a
 * huge value (an LLM prompt, a serialised payload) could exceed the
 * ingester's body limit on its own. Attribute, event and link counts keep
 * OpenTelemetry's limit of 128 each.
 */
function spanLimits(): { attributeValueLengthLimit?: number } {
	return process.env.OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT || process.env.OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT
		? {}
		: { attributeValueLengthLimit: 65_536 };
}

export function initAutterServer(options: AutterServerOptions): AutterServer {
	if (S.active) return S.active;

	// The option, then AUTTER_ENDPOINT, then AUTTER_RUNTIME_ENDPOINT: the same
	// endpoint `verify` and `doctor` check (endpoint.ts).
	const { endpoint } = resolveIngestEndpoint(options.endpoint);
	// Never "Bearer undefined": unset/empty/"undefined" is no key at all.
	const apiKey = resolveIngestKey(options.apiKey);
	const headers = authHeaders(apiKey);
	const ingestTarget = { endpoint, hasKey: apiKey !== null };
	const redactor = makeRedactor(options.redactAttributes ?? true);
	// Every trace exporter scrubs spans on the way out, whoever created them
	// (see redact-exporter.ts): secrets and PII, and URL query values.
	const queryPolicy = makeUrlQueryPolicy(options.keepQueryParams);
	// Identifying attributes (client IP, user agent, host name, command
	// line) are dropped at export unless kept (runtime-core identifying.ts).
	const identifying = makeIdentifyingAttributeFilter(
		options.keepIdentifyingAttributes ?? keepIdentifyingFromEnv(process.env[KEEP_IDENTIFYING_ATTRIBUTES_ENV]),
		options.dropAttributes ?? dropAttributesFromEnv(process.env[DROP_ATTRIBUTES_ENV]),
	);
	// Opt-in keyed hash of the client IP (client-ip.ts); null when off.
	const ipHasher = clientIpHasher(options.hashClientIp);
	const slowPerMinute = Number.isFinite(options.retainSlowTracesPerMinute)
		? Math.max(0, options.retainSlowTracesPerMinute!) : DEFAULT_SLOW_TRACES_PER_MINUTE;
	// One policy for every trace exporter: LLM spans keep prompt/completion
	// content only when they failed or were slow (tail-sampling.ts).
	const llmContent = new LlmContentPolicy(
		options.llmContent === "always" || options.llmContent === "never" ? options.llmContent : "slow-or-failed",
		slowPerMinute,
	);
	// Outermost: a failed batch (a refused key, an unreachable ingester) is
	// reported where it happens and never thrown (export-errors.ts).
	const traceExporter = () =>
		new GuardedSpanExporter(
			new CountingExporter(
				new LlmContentExporter(
					new RedactingSpanExporter(
						new IngestSpanExporter(new OTLPTraceExporter({ url: `${endpoint}/v1/traces`, headers }), ingestTarget),
						() => redactor,
						queryPolicy,
						identifying,
						ipHasher,
					),
					llmContent,
				),
			),
			"traces",
		);
	// Values set in OTEL_RESOURCE_ATTRIBUTES first, as on the NodeSDK's spans:
	// the same environment and release go on every resource, log records and
	// request summaries included.
	const { environment, release } = resolveDeploymentIdentity(options);
	// Environment variables only: the SDK never runs git (deployment.ts).
	const commit = detectCommit();

	// Debug mode: option OR AUTTER_DEBUG env (lifecycle seeds itself from the
	// env at import time — never clobber an env-enabled session here).
	if (isDebugEnabled() || options.debug === true) setDebugMode(true);
	debugLog(`initialising service=${options.service} endpoint=${endpoint} environment=${environment} release=${release ?? "none"}`);
	if (apiKey === null) warnMissingKey("server", options.service);
	else warnKeyKind(apiKey);
	S.redactor = redactor;
	configureExportErrors({ endpoint, onExportError: options.onExportError });
	const distro = options.distro ?? SDK_IDENTITY;
	configureCompatCheck({ endpoint, enabled: options.compatCheck !== false, sdk: distro });

	const resource = resourceFromAttributes({
		[ATTR_SERVICE_NAME]: options.service,
		"service.instance.id": (options.instanceId || process.env.AUTTER_RUNTIME_INSTANCE_ID || randomUUID()).slice(0, 128),
		...(release ? { [ATTR_SERVICE_VERSION]: release } : {}),
		...(commit ? { "deployment.commit": commit } : {}),
		// The current semantic-conventions name (log records already used it). A
		// value set in OTEL_RESOURCE_ATTRIBUTES, under either name, still wins:
		// the NodeSDK merges those over this resource.
		[ENVIRONMENT_ATTRIBUTE]: environment,
		// OTel semconv for SDK distributions: the ingester records which
		// Autter SDK version each service runs (version compatibility checks).
		"telemetry.distro.name": distro.name,
		"telemetry.distro.version": distro.version,
		// Tells the ingester request metrics arrive on the metrics pipe, so
		// it must not also fold our server spans into usage rollups (that
		// would double-count every sampled request)...
		"autter.metrics_wired": true,
		// ...for the requests whose metric carries their route: those
		// request spans say so (`autter.metric_has_route`, see
		// captureRequestRoute). Ingesters honour metrics_wired only with
		// this, so an older SDK, whose Next.js metrics have no route, keeps
		// its span-fed per-route counts.
		"autter.metrics_routes": true,
	});

	// ignoreErrors / sampleRate (1.8.0, EI-38), decided once per capture.
	const errorFilter = createErrorFilter({ ignoreErrors: options.ignoreErrors, sampleRate: options.sampleRate });
	const rootSampler = new TraceIdRatioBasedSampler(options.traceSampleRate ?? 0.01);
	const headSampler = new ParentBasedSampler({
		root: rootSampler,
		// Browsers (runtime-browser's traceparent) send unsampled parents: they
		// make no sampling decision. Apply this service's own rate to such
		// requests instead of never head-sampling them. The ratio sampler is
		// deterministic by trace id, so services sharing a rate still agree
		// with an upstream service that chose not to sample.
		remoteParentNotSampled: rootSampler,
	});
	const retainOnError = options.retainTracesOnError !== false;
	// Slow-trace retention (default on, adaptive per route): undefined →
	// the route's rolling p95 with a 500 ms floor; a positive number → that
	// fixed threshold; 0 / false (or a zero budget) → off.
	const slowOption = options.retainTracesAboveMs;
	const slowPolicy = slowPerMinute <= 0 || (slowOption !== undefined && !(typeof slowOption === "number" && slowOption > 0))
		? null
		: new SlowPolicy({ fixedThresholdMs: typeof slowOption === "number" ? slowOption : null, perMinute: slowPerMinute });
	const retainTraces = retainOnError || slowPolicy !== null;
	// Error- and slow-trace retention (both default on): unsampled spans are
	// still recorded in-process and briefly buffered, so a trace can be
	// exported in full once it turns out to contain an error or to be slow.
	// Rescued spans ride their own batch processor on the errors' 2 s flush
	// cadence. What the head sampler keeps says so ("head").
	let sampler: Sampler = new HeadReasonSampler(headSampler);
	if (retainTraces) sampler = new RecordUnsampledSampler(sampler);
	// LLM tracing is on by default: gen_ai/ai.* spans emitted through the
	// global provider (Vercel AI SDK, GenAI instrumentations) skip head
	// sampling so every model call reaches the ingester.
	if (options.llmTracing !== false) sampler = new LlmAwareSampler(sampler);
	// Outermost: sees every span start, so Next.js's route templates reach
	// the request's metric whatever the sampling decision (route-label.ts).
	sampler = new RouteLabelSampler(sampler);
	const errorTraceBuffer = retainTraces
		? new ErrorTraceRetentionProcessor(
				new BatchSpanProcessor(traceExporter(), { ...BATCH_LIMITS, scheduledDelayMillis: 2000 }),
				retainOnError,
				slowPolicy,
			)
		: null;

	const mainSpanProcessor = new BatchSpanProcessor(traceExporter(), BATCH_LIMITS);
	const metricReader = new PeriodicExportingMetricReader({
		exporter: new GuardedMetricExporter(
			new RedactingMetricExporter(
				new IngestMetricExporter(new OTLPMetricExporter({
					url: `${endpoint}/v1/metrics`,
					headers,
					// Deltas, not lifetime totals: the ingester SUMs data points
					// into runtime_metrics_1m, and the default (cumulative)
					// temporality would re-count every past request on each
					// 60 s export.
					temporalityPreference: AggregationTemporalityPreference.DELTA,
				}), ingestTarget),
				() => redactor,
				identifying,
			),
			"metrics",
		),
		exportIntervalMillis: options.metricIntervalMs ?? 60_000,
	});

	const sdk = new NodeSDK({
		resource,
		sampler,
		spanLimits: spanLimits(),
		spanProcessors: [
			mainSpanProcessor,
			...(errorTraceBuffer ? [errorTraceBuffer] : []),
		],
		metricReaders: [metricReader],
		views: [
			{ instrumentName: "http.server.duration", aggregation: { type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM, options: { boundaries:
				[5, 10, 25, 50, 100, 250, 500, 750, 1000, 1500, 2000, 3000, 5000, 7500, 10000, 15000, 20000, 30000, 60000, 120000],
			} } },
			{ instrumentName: "http.server.request.duration", aggregation: { type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM, options: { boundaries:
				[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 15, 20, 30, 60, 120],
			} } },
		],
		instrumentations: [
			// Since 0.221 this records only the stable HTTP names
			// (`http.request.method`, `url.path`, `url.query`,
			// `http.response.status_code`, `http.server.request.duration`);
			// every reader here and in the ingester also accepts the old ones.
			// Its own `redactedQueryParamsServer` default (signature-style
			// parameters) stays on as a first pass; url-query.ts then cuts
			// every `url.query` value not in keepQueryParams.
			new HttpInstrumentation({ responseHook: captureRequestRoute }),
			...((options.instrumentations ?? []) as never[]),
		],
	});
	try {
		sdk.start();
	} catch (error) {
		// Never take the host down at boot: errors, LLM calls and process
		// spans still ride the always-on provider below.
		reportExportError(error, "telemetry", "init");
	}
	patchLoadedHttpModules();
	const stopMemoryMetrics = options.memoryMetrics === false ? null : startMemoryMetrics();
	noteCompatFeature("endpoint_latency");
	if (stopMemoryMetrics) noteCompatFeature("memory_metrics");
	if (options.llmTracing !== false) noteCompatFeature("llm_calls");

	// Errors, LLM calls, and process spans must never be lost to head
	// sampling, so they go through a dedicated always-on provider with its
	// own batch processor.
	const alwaysOnProvider = new BasicTracerProvider({
		resource,
		sampler: new AlwaysOnSampler(),
		spanProcessors: [
			new BatchSpanProcessor(traceExporter(), { ...BATCH_LIMITS, scheduledDelayMillis: 2000 }),
		],
		spanLimits: spanLimits(),
	});
	const errorTracer = alwaysOnProvider.getTracer("autter-errors");
	// Process spans share the always-on provider (same OTLP pipe, no extra
	// exporter) under their own scope name.
	const processTracer = alwaysOnProvider.getTracer("autter-processes");
	// LLM calls likewise ride the always-on pipe — usage/cost accounting
	// cannot tolerate head sampling.
	const llmTracer = alwaysOnProvider.getTracer("autter-llm");

	function captureException(error: unknown, attributes?: Attributes): void {
		const isErrValue = isError(error);
		const reported = errorFilter({
			type: isErrValue ? String(error.name ?? "") : "Error",
			message: isErrValue ? String(error.message ?? "") : String(error),
			crash: attributes?.["autter.unhandled"] === true || attributes?.["autter.unhandled_rejection"] === true,
		});
		if (!reported) {
			// Decided once: a later hook reporting the same value (request
			// error middleware, onRequestError) finds it already captured.
			markCaptured(error);
			return;
		}
		// A captured error makes the surrounding trace worth keeping in full.
		errorTraceBuffer?.retainActiveTrace();
		telemetryStats.markCaptured();
		const isErr = isError(error);
		// Redaction is applied here AND at export time: secrets must not
		// leave the process even if an exporter misbehaves. Messages and
		// stacks are scrubbed too — `connect ECONNREFUSED
		// postgres://admin:hunter2@…` is the typical leak, not attributes.
		const message = redactor.text(isErr ? error.message : String(error));
		const stackText = isErr && error.stack ? redactor.text(error.stack) : "";
		// `fingerprint` groups the error (`autter.fingerprint` on the exception
		// event, so it never sticks to a reused request span).
		const split = splitFingerprint(attributes);
		const fingerprint = fingerprintEventAttributes(split.fingerprint, redactor.text);
		if (fingerprint["autter.fingerprint"]) noteCompatFeature("fingerprint_override");
		const redacted = redactor(split.attributes);

		// Prefer the live request span (the HTTP server span inside an Express
		// handler or error middleware) so the thrown exception and its failed
		// request stay one issue. Opening a separate error span here is what
		// used to split one failure into an "Error" group AND a "SpanError"
		// group: the request span carried only an error status (no exception
		// event), so the ingester synthesized a second SpanError occurrence.
		// Recording the exception onto the request span gives it a real
		// exception event (type, message, stack), so no SpanError is derived.
		// Global handlers (uncaught/unhandled) run with no active span, so we
		// still open a dedicated always-on error span for them.
		//
		// A crash never reuses the request span, even one still recording
		// (an async handler threw before answering): the process is about to
		// die and that span never ends, so nothing on it is exported. Its own
		// span, ended here and flushed by the crash monitor, is.
		const crash = attributes?.["autter.unhandled"] === true;
		const activeSpan = trace.getActiveSpan();
		const reuseActive = !crash && activeSpan?.isRecording() === true;
		const span = reuseActive
			? (activeSpan as Span)
			: errorTracer.startSpan(isErr ? error.name : "Error");
		// A span of its own carries the request it was raised in (route,
		// method, request id) itself: after the response the request span is
		// already exported, so the ingester cannot copy them from it.
		const scope = reuseActive ? undefined : requestScopeAttributes();
		// Coded errors (RuntimeError, catalogs, or ANY error with
		// code/why/fix/link/status/expected): autter.error.* on the span AND
		// on the exception event (one span can carry several exceptions);
		// cause chains on the event; `internal` on the span only.
		const structured = structuredErrorAttributes(error);
		const causes = errorAttributes(error);
		const declared = {
			...Object.fromEntries(Object.entries(causes).filter(([key]) => key !== "autter.error.internal")),
			...fingerprint,
		};
		const requestId = currentOperation()?.requestId;
		span.setAttributes({
			...scope,
			"autter.severity": "error",
			...redacted,
			...structured,
			...(requestId ? { "autter.request.id": requestId } : {}),
		});
		markCaptured(error);
		noteOperationError(error);
		notifyException(error, { ...redacted, ...fingerprint });

		if (isErr && stackText) {
			span.addEvent("exception", {
				"exception.type": error.name,
				"exception.message": message,
				"exception.stacktrace": stackText,
				...(redacted["autter.handled"] === true
					? { "autter.handled": true, "autter.sampled": redacted["autter.sampled"] === true }
					: {}),
				...declared,
				...breadcrumbEventAttributes(redactor.text, error),
			});
		} else {
			// No usable stack — an Error thrown without one, or a non-Error
			// value. Synthesize the call site (minus this frame) so the
			// occurrence keeps a code location instead of grouping every
			// stackless error onto one exception-type + message fingerprint.
			const stack = new Error().stack
				?.split("\n")
				.filter((line, i) => i === 0 || !line.includes("captureException"))
				.join("\n");
			span.addEvent("exception", {
				"exception.type": isErr ? error.name : "Error",
				"exception.message": message,
				...(stack ? { "exception.stacktrace": redactor.text(stack) } : {}),
				...(redacted["autter.handled"] === true
					? { "autter.handled": true, "autter.sampled": redacted["autter.sampled"] === true }
					: {}),
				...declared,
				...breadcrumbEventAttributes(redactor.text, error),
			});
		}
		span.setStatus({ code: SpanStatusCode.ERROR, message });
		// Only end spans we own. The request span is owned by the HTTP
		// instrumentation, which ends it when the response completes.
		if (!reuseActive) span.end();
	}

	function captureMessage(
		message: string,
		severity: AutterSeverity = "warning",
		attributes?: Attributes,
	): void {
		if (!errorFilter({ type: "Message", message: String(message), severity })) return;
		// Error-severity messages rescue their trace like exceptions do;
		// warnings/info are too chatty to justify exporting whole traces.
		if (severity === "error" || severity === "fatal") {
			errorTraceBuffer?.retainActiveTrace();
		}
		telemetryStats.markCaptured();
		// Same wire shape as an exception (an event named "exception" with
		// ERROR status is what the ingester turns into an occurrence), with
		// autter.severity carrying the level. A synthetic stack (minus this
		// frame) marks the call site so warnings group by origin.
		const stack = new Error().stack
			?.split("\n")
			.filter((line, i) => i === 0 || !line.includes("captureMessage"))
			.join("\n");
		const safeMessage = redactor.text(message);
		const span = errorTracer.startSpan("Message", {
			attributes: { "autter.severity": severity, ...redactor(attributes) },
		});
		span.addEvent("exception", {
			"exception.type": "Message",
			"exception.message": safeMessage,
			...(stack ? { "exception.stacktrace": redactor.text(stack) } : {}),
			"autter.severity": severity,
			...breadcrumbEventAttributes(redactor.text),
		});
		span.setStatus({ code: SpanStatusCode.ERROR, message: safeMessage });
		span.end();
	}

	function reportOutcome(name: string, message: string, attributes?: Attributes): void {
		if (!errorFilter({ type: "OutcomeFailure", message: `${name}: ${message}` })) return;
		errorTraceBuffer?.retainActiveTrace();
		telemetryStats.markCaptured();
		const activeSpan = trace.getActiveSpan();
		const reuseActive = activeSpan?.isRecording() === true;
		const span = reuseActive ? activeSpan : errorTracer.startSpan("OutcomeFailure");
		const safeOutcome = redactor({ "autter.outcome.name": name.slice(0, 200), "autter.outcome.message": message.slice(0, 1000) });
		const safeName = String(safeOutcome["autter.outcome.name"] ?? "operation");
		const safeMessage = String(safeOutcome["autter.outcome.message"] ?? "failed");
		span.addEvent("autter.outcome", {
			...redactor(attributes),
			"autter.outcome.status": "error",
			"autter.outcome.name": safeName,
			"autter.outcome.message": safeMessage,
		});
		span.setStatus({ code: SpanStatusCode.ERROR, message: safeMessage });
		if (!reuseActive) span.end();
	}
	/**
	 * A handled error (caught and logged, or a deliberate fallback): an
	 * exception event on the active span, or on its own always-on span, that
	 * never changes a span's status, so it never fails the request it
	 * happened in. Its severity and `autter.handled` marks ride on the event.
	 */
	function captureHandled(error: unknown, attributes: Attributes, severity: HandledSeverity): void {
		const isErr = isError(error);
		if (!errorFilter({
			type: isErr ? String(error.name ?? "") : "Error",
			message: isErr ? String(error.message ?? "") : String(error),
			severity,
		})) return;
		if (severity === "error") errorTraceBuffer?.retainActiveTrace();
		telemetryStats.markCaptured();
		const message = redactor.text(isErr ? error.message : String(error));
		const stack = isErr && error.stack
			? error.stack
			: new Error().stack?.split("\n").filter((line, i) => i === 0 || !/captureHandled|report(?:Degraded|LoggedError)/.test(line)).join("\n");
		const split = splitFingerprint(attributes);
		const fingerprint = fingerprintEventAttributes(split.fingerprint, redactor.text);
		const redacted = redactor(split.attributes);
		const activeSpan = trace.getActiveSpan();
		const reuseActive = activeSpan?.isRecording() === true;
		const span = reuseActive ? (activeSpan as Span) : errorTracer.startSpan(isErr ? error.name : "Error");
		markCaptured(error);
		notifyException(error, { ...redacted, ...fingerprint, "autter.severity": severity });
		span.addEvent("exception", {
			...redacted,
			"exception.type": isErr ? error.name : "Error",
			"exception.message": message,
			...(stack ? { "exception.stacktrace": redactor.text(stack) } : {}),
			"autter.severity": severity,
			...errorAttributes(error),
			...fingerprint,
			...breadcrumbEventAttributes(redactor.text, error),
		});
		if (!reuseActive) span.end();
	}

	configureRuntimeLogger({ endpoint, apiKey: apiKey ?? "", service: options.service, environment, distro,
		release, ...(commit ? { commit } : {}), options: options.logging, redact: redactor,
		run: (name, fn, attributes, links) => runWithSpan(processTracer, name, fn, redactor(attributes), links),
		reportOutcome,
	});
	S.hookRequests = options.logging?.requests === true;
	setHookAttackDetection(S.hookRequests ? options.logging?.attackDetection : undefined);
	S.expressErrors = options.captureExpressErrors !== false;
	if (S.expressErrors) installExpressErrorCapture();
	S.handled = captureHandled;
	startLoggedErrorCapture(options.captureLoggedErrors);

	let onCrash: ((err: unknown) => void) | null = null;
	let uninstallRejections: (() => void) | null = null;
	if (options.captureGlobalErrors !== false) {
		// `uncaughtExceptionMonitor` observes crashes WITHOUT changing the
		// process's exit semantics (unlike an `uncaughtException` listener).
		// Best-effort: the batch may not fully flush before the process dies.
		onCrash = (err) => {
			// Already recorded as an unhandled rejection (an app listener
			// rethrew it): one rejection stays one occurrence.
			if (recordedAsRejection(err)) return;
			captureException(err, { "autter.unhandled": true });
			if (options.autoFlush === false) void Promise.resolve(flushTarget.forceFlush()).catch(() => {});
		};
		process.on("uncaughtExceptionMonitor", onCrash);
		// Rejections Node does not crash on are recorded as errors; the ones
		// it would crash on are rethrown so they still crash (and reach the
		// monitor above). See unhandled-rejections.ts.
		if (options.captureUnhandledRejections !== false) {
			uninstallRejections = installUnhandledRejectionCapture((reason) =>
				captureException(reason, { "autter.unhandled_rejection": true }),
			);
		}
	}

	// Everything that buffers telemetry in-process, reachable as one unit:
	// auto-flush and the crash monitor push all of these out together
	// (NodeSDK exposes no forceFlush(), but the processors we handed it do).
	const flushTarget: FlushTarget = {
		forceFlush: async () => {
			const parts: Array<[AutterExportSignal, () => unknown]> = [
				["logs", () => flushRuntimeLogsOrThrow()],
				["traces", () => alwaysOnProvider.forceFlush()],
				["traces", () => mainSpanProcessor.forceFlush()],
				...(errorTraceBuffer
					? [["traces", () => errorTraceBuffer.forceFlush()] as [AutterExportSignal, () => unknown]]
					: []),
				["metrics", () => metricReader.forceFlush()],
			];
			const mark = exportErrorMark();
			const results = await Promise.allSettled(
				parts.map(([, run]) => Promise.resolve().then(run)),
			);

			const reasons: unknown[] = [];
			results.forEach((result, index) => {
				if (result.status !== "rejected") return;
				reasons.push(result.reason);
				// Auto-flush and crash flushes are not awaited by anyone who
				// could report this; what the exporters already reported is
				// skipped (export-errors.ts).
				reportUnexplained(result.reason, parts[index]![0], "flush", mark);
			});
			if (reasons.length) throw reasons;
		},
	};
	registerFlushTarget("active-server", flushTarget);

	let autoFlushHandle: AutoFlushHandle | null = null;
	if (options.autoFlush !== false) {
		autoFlushHandle = installAutterAutoFlush();
	}

	const server: AutterServer = {
		captureException,
		captureMessage,
		reportOutcome,
		withProcessSpan: (name, fn, attributes) =>
			runWithSpan(processTracer, name, fn, redactor(attributes)),
		withLlmCall: (info, fn) => runLlmSpan(llmTracer, info, fn),
		trackLlmCall: (call) => recordLlmCall(llmTracer, call),
		// Never rejects: failures are reported and returned (export-errors.ts).
		forceFlush: () => settleFlush("telemetry", "flush", () => flushTarget.forceFlush()),
		// Never rejects: an export that fails on the way out (a refused key,
		// an unreachable ingester) is printed and passed to onExportError.
		shutdown: async () => {
			const wasActive = S.active === server;
			await settleFlush("telemetry", "shutdown", async () => {
				// Before the logger stops: counts the burst limit still holds are sent.
				if (S.active === server) stopLoggedErrorCapture();
				const logShutdown = await Promise.allSettled([shutdownRuntimeLogger()]);
				if (onCrash) process.off("uncaughtExceptionMonitor", onCrash);
				uninstallRejections?.();
				stopMemoryMetrics?.();
				// Clear the shared state, so every copy is back to "not started"
				// (console output, captures on the global tracer).
				if (S.active === server) {
					S.active = null;
					S.alwaysOnProvider = null;
					S.handled = null;
					S.hookRequests = false;
					S.expressErrors = false;
					S.redactor = makeRedactor(true);
				}
				autoFlushHandle?.dispose();
				autoFlushHandle = null;
				unregisterFlushTargets();
				telemetryStats.markAllFlushed();
				const stopped = await Promise.allSettled([alwaysOnProvider.shutdown(), sdk.shutdown()]);
				const failures = [...logShutdown, ...stopped]
					.filter((result): result is PromiseRejectedResult => result.status === "rejected")
					.map((result) => result.reason);
				if (failures.length) throw failures;
			});
			// After the shutdown's own failures reached the app's onExportError.
			if (wasActive && S.active === null) resetExportErrors();
		},
	};
	S.active = server;
	S.alwaysOnProvider = alwaysOnProvider;
	return server;
}

/** Module-level convenience — routes to the active server, or degrades to a
 * span on the global tracer so libraries can call it unconditionally. */
export function captureException(
	error: unknown,
	attributes?: Attributes,
): void {
	if (S.active) {
		S.active.captureException(error, attributes);
		return;
	}
	if (S.loggerOnlyCapture) {
		S.loggerOnlyCapture(error, attributes);
		return;
	}
	markCaptured(error);
	noteOperationError(error);
	const split = splitFingerprint(attributes);
	const fingerprint = fingerprintEventAttributes(split.fingerprint, S.redactor.text);
	notifyException(error, { ...split.attributes, ...fingerprint });
	// Before initAutterServer the span rides the host's global provider,
	// whose exporter we don't control — so scrub here, at capture time. The
	// span is this error's own, so the fingerprint can ride on it.
	const span = trace
		.getTracer("autter-errors")
		.startSpan(isError(error) ? error.name : "Error", {
			attributes: { ...S.redactor(split.attributes), ...fingerprint },
		});
	recordError(span, error);
	span.end();
}

/** @internal */
export function setLoggerOnlyCapture(
	fn: ((error: unknown, attributes?: Attributes) => void) | null,
	handled: HandledCapture | null = null,
): void {
	S.loggerOnlyCapture = fn;
	S.loggerOnlyHandled = handled;
}

/**
 * @internal Record a handled error (caught-errors.ts): through the active
 * tracker or logger-only mode, else on the global tracer like
 * `captureException`, without an error status.
 */
export function captureHandledError(error: unknown, attributes: Attributes, severity: HandledSeverity): void {
	if (S.active) {
		S.handled?.(error, attributes, severity);
		return;
	}
	if (S.loggerOnlyHandled) {
		S.loggerOnlyHandled(error, attributes, severity);
		return;
	}
	markCaptured(error);
	const split = splitFingerprint(attributes);
	notifyException(error, { ...split.attributes, "autter.severity": severity });
	const span = trace.getTracer("autter-errors").startSpan(isError(error) ? error.name : "Error");
	span.addEvent("exception", {
		...S.redactor(split.attributes),
		"exception.type": isError(error) ? error.name : "Error",
		"exception.message": S.redactor.text(isError(error) ? error.message : String(error)),
		...(isError(error) && error.stack ? { "exception.stacktrace": S.redactor.text(error.stack) } : {}),
		"autter.severity": severity,
		...errorAttributes(error),
		...fingerprintEventAttributes(split.fingerprint, S.redactor.text),
	});
	span.end();
}
/** @internal True while initAutterServer's NodeSDK pipeline is active (in any copy). */
export function serverActive(): boolean {
	return S.active !== null;
}
/** @internal Redacted structured-error span attributes (logger-only mode). */
export { structuredErrorAttributes };

setRequestExceptionCapturer((error, attributes) => captureException(error, attributes));
setHandledCapture(captureHandledError);
setRequestSpanAnnotator((attributes) => {
	const span = trace.getActiveSpan();
	if (span?.isRecording()) span.setAttributes(S.redactor(splitFingerprint(attributes).attributes));
});

/**
 * Module-level convenience — see AutterServer.withProcessSpan. Before
 * initAutterServer runs it degrades to the global tracer, where the span is
 * subject to that provider's own sampling instead of the always-on pipe.
 */
export function withProcessSpan<T>(
	name: string,
	fn: () => T | Promise<T>,
	attributes?: Attributes,
): Promise<T> {
	if (S.active) return S.active.withProcessSpan(name, fn, attributes);
	return runWithSpan(
		trace.getTracer("autter-processes"),
		name,
		fn,
		S.redactor(attributes),
	);
}

/**
 * Module-level convenience — see AutterServer.withLlmCall. Before
 * initAutterServer runs it degrades to the global tracer, where the span is
 * subject to that provider's own sampling instead of the always-on pipe.
 */
export function withLlmCall<T>(
	info: LlmCallInfo,
	fn: (llm: LlmCallHandle) => T | Promise<T>,
): Promise<T> {
	if (S.active) return S.active.withLlmCall(info, fn);
	return runLlmSpan(trace.getTracer("autter-llm"), info, fn);
}

/** Module-level convenience — see AutterServer.trackLlmCall. */
export function trackLlmCall(call: TrackedLlmCall): void {
	if (S.active) {
		S.active.trackLlmCall(call);
		return;
	}
	recordLlmCall(trace.getTracer("autter-llm"), call);
}

/** Module-level convenience for warnings/info — see AutterServer.captureMessage. */
export function captureMessage(
	message: string,
	severity: AutterSeverity = "warning",
	attributes?: Attributes,
): void {
	if (S.active) {
		S.active.captureMessage(message, severity, attributes);
		return;
	}
	const safeMessage = S.redactor.text(message);
	const span = trace.getTracer("autter-errors").startSpan("Message", {
		attributes: { "autter.severity": severity, ...S.redactor(attributes) },
	});
	span.addEvent("exception", {
		"exception.type": "Message",
		"exception.message": safeMessage,
		"autter.severity": severity,
		...breadcrumbEventAttributes(S.redactor.text),
	});
	span.setStatus({ code: SpanStatusCode.ERROR, message: safeMessage });
	span.end();
}

/** Portable OTLP `autter.outcome` event for failed results without exceptions. */
export function reportOutcome(name: string, message: string, attributes?: Attributes): void {
	if (S.active) return S.active.reportOutcome(name, message, attributes);
	const span = trace.getTracer("autter-outcomes").startSpan("OutcomeFailure");
	const safeOutcome = redactAttributes({ "autter.outcome.name": name.slice(0, 200), "autter.outcome.message": message.slice(0, 1000) });
	const safeName = String(safeOutcome["autter.outcome.name"] ?? "operation");
	const safeMessage = String(safeOutcome["autter.outcome.message"] ?? "failed");
	span.addEvent("autter.outcome", {
		...redactAttributes(attributes),
		"autter.outcome.status": "error",
		"autter.outcome.name": safeName,
		"autter.outcome.message": safeMessage,
	});
	span.setStatus({ code: SpanStatusCode.ERROR, message: safeMessage });
	span.end();
}

/** Capture surface with guaranteed redaction, regardless of how the host app
 * configured initAutterServer — for library authors whose calls must never
 * forward PII even when the host disabled it. Routes to the active server
 * (or degrades to the global tracer exactly like captureException). */
export interface SafeCapture {
	captureException(error: unknown, attributes?: Attributes): void;
	captureMessage(
		message: string,
		severity?: AutterSeverity,
		attributes?: Attributes,
	): void;
}

/**
 * Build a redacting capture wrapper:
 *
 *   const safe = makeSafeCapture();
 *   safe.captureException(err, { "user.email": email }); // masked before export
 *
 * The returned functions have the same signatures as their plain twins;
 * every attribute passes through redactAttributes() first. Note that when
 * the host has NOT disabled redaction this is belt-and-braces (already on by
 * default) — its value is enforcing privacy inside libraries and wrappers.
 */
export function makeSafeCapture(options?: RedactOptions): SafeCapture {
	const clean = (attributes?: Attributes): Attributes | undefined =>
		attributes ? { ...redactAttributes(attributes, options) } : undefined;
	return {
		captureException: (error, attributes) =>
			captureException(error, clean(attributes)),
		captureMessage: (message, severity, attributes) =>
			captureMessage(message, severity ?? "warning", clean(attributes)),
	};
}

/** Tracer from the always-on provider (never head-sampled), or the global
 * provider when initAutterServer hasn't run — so wrappers are safe to call
 * unconditionally from library code. */
function alwaysOnTracer(name: string): Tracer {
	return S.alwaysOnProvider
		? S.alwaysOnProvider.getTracer(name)
		: trace.getTracer(name);
}

/** @internal Tracer used by the LLM wrappers — always-on once initialised. */
export function autterLlmTracer(): Tracer {
	return alwaysOnTracer("autter-llm");
}

/**
 * Emit one clearly-named fake LLM call (provider/model "autter-selftest",
 * 1 input + 1 output token, cost 0) and force-flush it, returning the
 * traceId — proves LLM traces reach the ingester without calling any real
 * model. For setup verification only; requires initAutterServer.
 *
 * Never rejects, so it is safe to await in an Express 4 route: `ok` says
 * whether the trace was delivered, `errors` why not (a 401 is a wrong ingest
 * key). Failures are also printed and passed to `onExportError`.
 */
export async function emitLlmSelftestTrace(): Promise<LlmSelftestResult> {
	const provider = S.alwaysOnProvider;
	if (!provider) {
		const error = reportSdkProblem(
			"not_initialized",
			"selftest",
			"emitLlmSelftestTrace() requires initAutterServer() to have been called — nothing was sent",
		);
		return { traceId: "", ok: false, errors: [error] };
	}
	let traceId = "";
	try {
		await withLlmCall(
			{
				provider: "autter-selftest",
				model: "autter-selftest",
				attributes: { "autter.selftest": true },
			},
			(llm) => {
				traceId = trace.getActiveSpan()?.spanContext().traceId ?? "";
				llm.setUsage({ inputTokens: 1, outputTokens: 1 });
				llm.setCost(0);
			},
		);
	} catch (error) {
		return { traceId, ok: false, errors: reportExportError(error, "traces", "selftest") };
	}
	const flushed = await settleFlush("traces", "selftest", () => provider.forceFlush());
	return { traceId, ...flushed };
}
