/**
 * Server half of @autter/runtime-next. Safe to import anywhere Node runs:
 * `instrumentation.ts`, route handlers, server components, server actions.
 *
 * 1. `instrumentation.ts` (server tracing):
 *
 *      export async function register() {
 *        if (process.env.NEXT_RUNTIME === "nodejs") {
 *          const { registerAutter } = await import("@autter/runtime-next");
 *          registerAutter({
 *            apiKey: process.env.AUTTER_RUNTIME_KEY!,
 *            service: "web-app",
 *            release: process.env.GIT_SHA,
 *          });
 *        }
 *      }
 *
 * 2. `app/api/autter-runtime/route.ts` (browser relay):
 *
 *      import { createAutterRelayRoute } from "@autter/runtime-next";
 *      export const { POST } = createAutterRelayRoute({
 *        apiKey: process.env.AUTTER_RUNTIME_KEY!,
 *      });
 *
 * 3. Route handlers as request wide events (1.5.0):
 *
 *      import { withRuntimeRequest, runtimeContext } from "@autter/runtime-next";
 *      export const POST = withRuntimeRequest(async (request) => {
 *        runtimeContext.set({ cart: { items: 3 } });
 *        return Response.json({ ok: true });
 *      }, { name: "checkout" });
 *
 *    The log flush is handed to Next's `after()` automatically.
 *
 * 4. Route handlers that answer thrown errors (RF-04):
 *
 *      import { withAutter, RuntimeError } from "@autter/runtime-next";
 *      export const GET = withAutter(async (request) => {
 *        throw new RuntimeError({ status: 404, code: "orders.not_found", message: "No such order" });
 *      });
 *
 *    The thrown 404 is recorded with its stack and answered as a 404.
 *
 * Browser tracker + error boundary live in `@autter/runtime-next/client`;
 * `middleware.ts` (edge runtime) uses `@autter/runtime-next/edge`.
 */

import {
	createBrowserRelayFetchHandler,
	initAutterServer,
	runtimeContext,
	withRuntimeRequest as nodeWithRuntimeRequest,
	type AutterServer,
	type AutterServerOptions,
	type RelayOptions,
	type RuntimeRequestOptions,
} from "@autter/runtime-node";
import pkg from "../package.json" with { type: "json" };
import { isNextControlFlow } from "./control-flow.js";
import { nextWaitUntil } from "./next-context.js";

export {
	createRuntimeLogger,
	runtimeLogger,
	withRuntimeOperation,
	flushRuntimeLogs,
	runtimeLogStats,
	type RuntimeOperation,
	type RuntimeOutcome,
	type RuntimeLogContext,
	type RuntimeLogContextValue,
	type RuntimeLogLevel,
	type RuntimeLoggingOptions,
	captureException as captureServerException,
	captureMessage as captureServerMessage,
	reportOutcome as reportServerOutcome,
	withProcessSpan,
	withLlmCall,
	trackLlmCall,
	instrumentLlmClient,
	emitLlmSelftestTrace,
	makeSafeCapture,
	installAutterAutoFlush,
	redactAttributes,
	// 1.5.0 — request wide events, coded errors, logger-only mode
	// (`runtimeContext.degraded(err, reason)`: a deliberate fallback, RF-02)
	runtimeContext,
	runInBackground,
	autterRequests,
	autterFastify,
	autterErrorResponse,
	// Server error hooks: thrown errors keep their stack.
	autterErrorHandler,
	autterFastifyErrors,
	autterKoa,
	// Decoys for custom servers; middleware.ts uses `withAutter({ decoys })`.
	autterDecoys,
	autterFastifyDecoys,
	autterFetchDecoys,
	autterKoaDecoys,
	autterRateLimit,
	autterFastifyRateLimit,
	autterFetchRateLimit,
	autterKoaRateLimit,
	autterAccessRules,
	autterFastifyAccessRules,
	autterFetchAccessRules,
	autterKoaAccessRules,
	AutterInjectionError,
	autterInjection,
	autterKoaInjection,
	captureRequestError,
	RuntimeError,
	defineRuntimeErrors,
	isRuntimeErrorLike,
	toClientError,
	errorAttributes,
	CODE_PATTERN,
	initAutterLogging,
	enrichUserAgent,
	enrichRequestSize,
	enrichEdgeGeo,
	enrichDeployment,
	otlpSink,
	consoleSink,
	fileSink,
	redactText,
	addBreadcrumb,
} from "@autter/runtime-node";

export type {
	LlmCallHandle,
	LlmCallInfo,
	LlmUsage,
	TrackedLlmCall,
	InstrumentLlmOptions,
	SafeCapture,
	AutoFlushHandle,
	AutoFlushOptions,
	FlushTarget,
	RedactOptions,
	RuntimeOperationKind,
	RuntimeOperationOptions,
	RuntimeContextHandle,
	RuntimeEnricher,
	RuntimeEnrichEvent,
	RuntimeEnrichContext,
	RuntimeEvent,
	RuntimeRequestOptions,
	AutterRequestsOptions,
	AutterErrorResponseOptions,
	AutterErrorHandlerOptions,
	AutterAttackDetectionOptions,
	AutterDecoyOptions,
	AutterFetchDecoyOptions,
	AutterFetchRateLimitOptions,
	AutterRateLimitOptions,
	AutterAccessRuleOptions,
	AutterFetchAccessRuleOptions,
	AutterInjectionOptions,
	AutterLogging,
	AutterLoggingOptions,
	RuntimeErrorDefinition,
	RuntimeErrorExtras,
	RuntimeErrorOptions,
	RuntimeErrorLike,
	RuntimeErrorFactory,
	RuntimeErrorCatalog,
	ClientErrorBody,
	RuntimeCarrier,
	RuntimeSink,
	RuntimeSinkContext,
	OtlpSinkOptions,
	ConsoleSinkOptions,
	FileSinkOptions,
	Breadcrumb,
	BreadcrumbInput,
	CaptureLoggedErrorsOption,
	LoggedErrorSource,
} from "@autter/runtime-node";
export type { AutterServer, AutterServerOptions, RelayOptions };

/** Server OTel init for Next.js `instrumentation.ts`. */
export function registerAutter(options: AutterServerOptions): AutterServer {
	// Report as @autter/runtime-next so version checks and the dashboard
	// name the package the app actually installs.
	return initAutterServer({
		distro: { name: "@autter/runtime-next", version: (pkg as { version: string }).version },
		...options,
	});
}

/**
 * App Router relay route: `export const { POST } = createAutterRelayRoute({...})`.
 *
 * The relay answers 202 at once and forwards to the ingester afterwards. On
 * Vercel and other serverless hosts the function can stop as soon as the
 * response is sent, so the forward is handed to Next's `after()` (Next 15+;
 * `unstable_after` on 14.2), else to the request context's `waitUntil`
 * (edge runtime). A `waitUntil` you pass wins.
 */
export function createAutterRelayRoute(options: RelayOptions): {
	POST: (request: Request) => Promise<Response>;
} {
	return { POST: createBrowserRelayFetchHandler({ ...options, waitUntil: options.waitUntil ?? keepAlive }) };
}

/**
 * Keeps the platform running until `promise` settles: Next's after() when it
 * is loaded and works in this scope, else the request context's waitUntil,
 * else after() once it has loaded. Never throws.
 */
function keepAlive(promise: Promise<unknown>): void {
	if (after) {
		try {
			after(promise);
			return;
		} catch {
			/* Outside a request scope: try the request context. */
		}
	}
	const waitUntil = nextWaitUntil();
	if (waitUntil) {
		try {
			waitUntil(promise);
			return;
		} catch {
			/* No usable request context. */
		}
	}
	if (after === undefined) scheduleAfter(promise);
}

type AfterFn = (task: Promise<unknown> | (() => unknown)) => void;
let after: AfterFn | null | undefined;
// Resolve Next's after() once, eagerly, so it can be called synchronously
// inside the request scope. Absent (Next < 15, or outside Next): fail soft —
// the flush still runs, just without being awaited by the platform.
const afterReady: Promise<AfterFn | null> = (async () => {
	try {
		const specifier = "next/server";
		const mod = (await import(/* webpackIgnore: true */ specifier)) as {
			after?: AfterFn;
			unstable_after?: AfterFn;
		};
		after = mod.after ?? mod.unstable_after ?? null;
	} catch {
		after = null;
	}
	return after;
})();

function scheduleAfter(promise: Promise<unknown>): void {
	const run = (fn: AfterFn | null | undefined) => {
		if (!fn) return;
		try {
			fn(promise);
		} catch {
			/* outside a request scope — the flush is already in flight */
		}
	};
	if (after !== undefined) run(after);
	else void afterReady.then(run);
}

/**
 * Next.js-aware `withRuntimeRequest`: identical to the runtime-node wrapper,
 * but the log flush is handed to `after()` from `next/server` (Next 15+;
 * `unstable_after` on 14.2) unless you pass your own `waitUntil`.
 */
export function withRuntimeRequest<A extends unknown[]>(
	handler: (request: Request, ...rest: A) => Response | Promise<Response>,
	options: RuntimeRequestOptions = {},
): (request: Request, ...rest: A) => Promise<Response> {
	return nodeWithRuntimeRequest(handler, {
		...options,
		routeMatched: true,
		waitUntil: options.waitUntil ?? scheduleAfter,
	});
}

export interface AutterRouteOptions extends Omit<RuntimeRequestOptions, "capture" | "errorResponse"> {
	/**
	 * Which thrown errors are reported. Default: every one except Next's
	 * control-flow signals (`redirect()`, `notFound()`, …), which always
	 * pass through to Next untouched.
	 */
	capture?: boolean | ((error: unknown) => boolean);
}

/**
 * Route handler wrapper (RF-04): a request summary like `withRuntimeRequest`,
 * and a thrown error is recorded with its stack on the request span, then
 * answered with `toClientError` JSON and the error's own status, so a thrown
 * 4xx (a `RuntimeError` with `status: 404`, any error with a 4xx `status`)
 * stays a 4xx and keeps its stack instead of becoming an anonymous 500.
 * Next's `redirect()` / `notFound()` signals are rethrown for Next to
 * answer, and never reported.
 *
 *   export const POST = withAutter(async (request) => {
 *     const order = await findOrder(request);
 *     if (!order) throw new RuntimeError({ status: 404, code: "orders.not_found", message: "No such order" });
 *     return Response.json(order);
 *   });
 */
export function withAutter<A extends unknown[]>(
	handler: (request: Request, ...rest: A) => Response | Promise<Response>,
	options: AutterRouteOptions = {},
): (request: Request, ...rest: A) => Promise<Response> {
	const rule = options.capture;
	return withRuntimeRequest(
		async (request: Request, ...rest: A) => {
			try {
				return await handler(request, ...rest);
			} catch (error) {
				// Next answers it (a redirect, a 404 page): the request did not fail.
				if (isNextControlFlow(error)) runtimeContext.outcome("succeeded");
				throw error;
			}
		},
		{
			...options,
			capture: (error) =>
				!isNextControlFlow(error) && (typeof rule === "function" ? rule(error) === true : rule !== false),
			errorResponse: (error) => !isNextControlFlow(error),
		},
	);
}
