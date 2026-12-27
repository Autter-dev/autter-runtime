import { RateLimiter, type RateLimitOptions } from "@autter/runtime-core";
import { addFastifyGate, coversEveryRoute, expressGate, fetchGate, gateOf, koaGate, type Gate } from "./gates.js";

export type { RateLimitOptions as AutterRateLimitOptions } from "@autter/runtime-core";

/**
 * Per-visitor rate limits for Node servers (the rules: runtime-core
 * rate-limit.ts). Every call has its own counts, so an app can mount several.
 * A limited request is recorded once a minute a visitor and gets no request
 * summary. `AUTTER_RATE_LIMIT=off` or `watch` overrides `respond`.
 */
function limiter(options: RateLimitOptions): Gate {
	const limits = new RateLimiter(options, process.env.AUTTER_RATE_LIMIT);
	return gateOf((request) => limits.check(request), "autter.rate_limit");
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
	return expressGate(limiter(options));
}

/** Fastify (4/5) plugin. Behind a proxy, set `trustProxy` to your proxies' addresses. */
export function autterFastifyRateLimit(
	fastify: { addHook(name: string, hook: (...args: never[]) => unknown): unknown },
	options: RateLimitOptions | undefined,
	done: (error?: Error) => void,
): void {
	addFastifyGate(fastify, limiter(options ?? {}));
	done();
}
coversEveryRoute(autterFastifyRateLimit, "autter-runtime-rate-limit");

/** Koa (2/3) middleware, before your routes. */
export function autterKoaRateLimit(options: RateLimitOptions) {
	return koaGate(limiter(options));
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
	return fetchGate(handler, limiter(rules), clientAddress);
}
