import { AccessRules, type AccessRuleOptions } from "@autter/runtime-core";
import { addFastifyGate, coversEveryRoute, expressGate, fetchGate, gateOf, koaGate, type Gate } from "./gates.js";
import { searchEngineCheck } from "./search-engines.js";

export type { AccessRuleOptions as AutterAccessRuleOptions } from "@autter/runtime-core";

/**
 * Bot and country rules for Node servers (the rules: runtime-core
 * access-rules.ts). A request that is turned away is recorded once a minute a
 * visitor and gets no request summary. `AUTTER_ACCESS_RULES=off` or `watch`
 * overrides `respond`.
 */
function access(options: AccessRuleOptions): Gate {
	const rules = new AccessRules(options, process.env.AUTTER_ACCESS_RULES, searchEngineCheck());
	return gateOf((request) => rules.check(request), "autter.access");
}

/**
 * Express (4/5) / Connect middleware, after `autterRequests()` and before your
 * routes:
 *
 *   app.use(autterAccessRules({ bots: ["ai-training", "scanners", "fake"], respond: "block" }));
 */
export function autterAccessRules(options: AccessRuleOptions) {
	return expressGate(access(options));
}

/** Fastify (4/5) plugin. */
export function autterFastifyAccessRules(
	fastify: { addHook(name: string, hook: (...args: never[]) => unknown): unknown },
	options: AccessRuleOptions | undefined,
	done: (error?: Error) => void,
): void {
	addFastifyGate(fastify, access(options ?? {}));
	done();
}
coversEveryRoute(autterFastifyAccessRules, "autter-runtime-access-rules");

/** Koa (2/3) middleware, before your routes. */
export function autterKoaAccessRules(options: AccessRuleOptions) {
	return koaGate(access(options));
}

export interface AutterFetchAccessRuleOptions extends AccessRuleOptions {
	/** The client's address, from what your host sets itself. `allow` and "fake" bots need it. */
	clientAddress?: (request: Request) => string | null | undefined;
}

/** Wrap a whole fetch-style app (Hono, Remix, `Bun.serve`). */
export function autterFetchAccessRules<A extends unknown[]>(
	handler: (request: Request, ...rest: A) => Response | Promise<Response>,
	options: AutterFetchAccessRuleOptions,
): (request: Request, ...rest: A) => Promise<Response> {
	const { clientAddress, ...rules } = options;
	return fetchGate(handler, access(rules), clientAddress);
}
