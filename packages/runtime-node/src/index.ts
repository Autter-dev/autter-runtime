export {
	createBrowserRelayHandler,
	createBrowserRelayFetchHandler,
	sanitizeBrowserPayload,
	checkBrowserPayload,
	type RelayPayloadIssue,
	type RelayOptions,
} from "./relay.js";
export {
	initAutterServer,
	captureException,
	captureMessage,
	reportOutcome,
	withProcessSpan,
	withLlmCall,
	trackLlmCall,
	emitLlmSelftestTrace,
	makeSafeCapture,
	type AutterServerOptions,
	type AutterServer,
	type AutterSeverity,
	type LlmCallInfo,
	type LlmCallHandle,
	type LlmUsage,
	type TrackedLlmCall,
	type SafeCapture,
	type LlmSelftestResult,
	type AutterExportError,
	type AutterExportErrorHandler,
	type AutterFlushResult,
} from "./server.js";
export type { LlmContentMode, RetentionReason } from "./tail-sampling.js";
export type {
	AutterExportErrorKind,
	AutterExportOperation,
	AutterExportSignal,
} from "./export-errors.js";
export {
	installAutterAutoFlush,
	type AutoFlushHandle,
	type AutoFlushOptions,
	type FlushTarget,
} from "./lifecycle.js";
export {
	redactAttributes,
	redactText,
	IDENTIFYING_ATTRIBUTE_KEYS,
	type KeepIdentifyingAttributes,
	type RedactOptions,
} from "./redact.js";
export { hashClientIp, type HashClientIpOption } from "./client-ip.js";
export {
	instrumentLlmClient,
	type InstrumentLlmOptions,
} from "./llm-instrument.js";
export { startCaughtExceptionSampler } from "./caught-exceptions.js";
export {
	createRuntimeLogger,
	runtimeLogger,
	withRuntimeOperation,
	flushRuntimeLogs,
	runtimeLogStats,
	runtimeContext,
	runInBackground,
	type RuntimeLogContext,
	type RuntimeLogContextValue,
	type RuntimeLogLevel,
	type RuntimeOutcome,
	type RuntimeOperation,
	type RuntimeOperationKind,
	type RuntimeOperationOptions,
	type RuntimeLoggingOptions,
	type RuntimeContextHandle,
	type RuntimeEnricher,
	type RuntimeEnrichEvent,
	type RuntimeEnrichContext,
	type RuntimeEvent,
} from "./logger.js";
export {
	autterRequests,
	autterFastify,
	autterErrorResponse,
	captureRequestError,
	withRuntimeRequest,
	type AutterRequestsOptions,
	type AutterErrorResponseOptions,
	type RuntimeRequestOptions,
} from "./requests.js";
export type { AutterAttackDetectionOptions } from "./attack-detection.js";
export {
	autterErrorHandler,
	autterFastifyErrors,
	autterKoa,
	type AutterErrorHandlerOptions,
} from "./framework-errors.js";
export {
	autterDecoys,
	autterFastifyDecoys,
	autterFetchDecoys,
	autterKoaDecoys,
	type AutterDecoyOptions,
	type AutterFetchDecoyOptions,
} from "./decoys.js";
export {
	autterFastifyRateLimit,
	autterFetchRateLimit,
	autterKoaRateLimit,
	autterRateLimit,
	type AutterFetchRateLimitOptions,
	type AutterRateLimitOptions,
} from "./rate-limit.js";
export {
	autterAccessRules,
	autterFastifyAccessRules,
	autterFetchAccessRules,
	autterKoaAccessRules,
	type AutterAccessRuleOptions,
	type AutterFetchAccessRuleOptions,
} from "./access-rules.js";
export {
	AutterInjectionError,
	autterInjection,
	autterKoaInjection,
	type AutterInjectionOptions,
	type InjectionKind,
} from "./injection.js";
export {
	unhandledRejectionsMode,
	type UnhandledRejectionsMode,
} from "./unhandled-rejections.js";
export * from "./errors.js";
export {
	initAutterLogging,
	type AutterLogging,
	type AutterLoggingOptions,
} from "./logging-only.js";
export {
	enrichUserAgent,
	enrichRequestSize,
	enrichEdgeGeo,
	enrichDeployment,
} from "./enrichers.js";
export {
	otlpSink,
	consoleSink,
	fileSink,
	type RuntimeSink,
	type RuntimeSinkContext,
	type OtlpSinkOptions,
	type ConsoleSinkOptions,
	type FileSinkOptions,
} from "./sinks.js";
export {
	fetchIngesterCompat,
	evaluateCompat,
	COMPAT_MANIFEST,
	INGESTER_VERSION_HEADER,
	SDK_IDENTITY,
	type CompatIssue,
	type IngesterCompatInfo,
	type SdkIdentity,
} from "./compat.js";
export { runDoctor, type DoctorOptions, type DoctorReport } from "./doctor.js";
export { runVerify, type VerifyOptions, type VerifyReport, type VerifyStep } from "./verify.js";
export { addBreadcrumb } from "./breadcrumbs.js";
export type {
	Breadcrumb,
	BreadcrumbInput,
	BreadcrumbLevel,
	BreadcrumbType,
	CaptureLoggedErrorsOption,
	LoggedErrorSource,
} from "@autter/runtime-core";
