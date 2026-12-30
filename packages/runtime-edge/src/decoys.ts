import {
	AccessRules,
	AttackSignals,
	DECOY_SECRET_MIN_LENGTH,
	DecoyEngine,
	RateLimiter,
	attackAttributes,
	withClient,
	type AccessRuleOptions,
	type AttackDetectionOptions,
	type DecoyAnswer,
	type DecoyEvent,
	type DecoyOptions,
	type DecoyPlan,
	type DecoyRequest,
	type DecoySigner,
	type RateLimitOptions,
} from "@autter/runtime-core";

export interface EdgeDecoyOptions extends DecoyOptions {
	/**
	 * Answer decoy paths before your handler runs instead of only where it
	 * returns 404. For code that never returns the 404 itself: Next.js
	 * middleware, or a worker in front of a single-page app that answers every
	 * path with index.html. List any such path you really serve in `ignore`.
	 */
	beforeHandler?: boolean;
	/**
	 * The client's address. Default: what Cloudflare Workers and Vercel set
	 * themselves. Elsewhere pass one, or nobody is blocked: any client can send
	 * an `X-Forwarded-For` header.
	 */
	clientAddress?: (request: Request) => string | null | undefined;
}

function variable(env: unknown, name: string): string | undefined {
	try {
		const bound = (env as Record<string, unknown> | null | undefined)?.[name];
		if (typeof bound === "string") return bound;
		return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
	} catch {
		return undefined;
	}
}

/** What signs planted keys and client hashes. */
export const edgeSecret = (options: boolean | EdgeDecoyOptions | undefined, apiKey: string | undefined, env: unknown): string | undefined =>
	(typeof options === "object" ? options.secret : undefined) ?? variable(env, "AUTTER_DECOY_SECRET") ?? apiKey;

/** Headers are trusted only on the host that overwrites them. */
function hostAddress(request: Request, env: unknown): string | undefined {
	if ((request as { cf?: unknown }).cf) return request.headers.get("cf-connecting-ip") ?? undefined;
	if (variable(env, "VERCEL"))
		return request.headers.get("x-vercel-forwarded-for") ?? request.headers.get("x-real-ip") ?? undefined;
	return undefined;
}

export interface EdgeRateLimitOptions extends RateLimitOptions {
	/** The client's address, as for decoys. Without one nobody is limited. */
	clientAddress?: (request: Request) => string | null | undefined;
}

export interface EdgeAccessRuleOptions extends AccessRuleOptions {
	/** The client's address, as for decoys. Only `allow` needs it. */
	clientAddress?: (request: Request) => string | null | undefined;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const newId = (): string => hex(crypto.getRandomValues(new Uint8Array(6)));

async function signAll(secret: string, texts: readonly string[]): Promise<DecoySigner> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signed = new Map<string, string>();
	await Promise.all(
		texts.map(async (text) => signed.set(text, hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)))))),
	);
	return (text) => signed.get(text) ?? "";
}

function viewOf(request: Request, env: unknown, clientAddress?: EdgeDecoyOptions["clientAddress"]): DecoyRequest {
	const url = new URL(request.url);
	return {
		method: request.method,
		url: url.pathname + url.search,
		header: (name) => request.headers.get(name) ?? undefined,
		address: (clientAddress ? clientAddress(request) : hostAddress(request, env)) ?? undefined,
	};
}

const toResponse = (request: Request, answer: DecoyAnswer): Response =>
	new Response(request.method === "HEAD" ? null : answer.body, { status: answer.status, headers: answer.headers });

export interface EdgeDecoyVisit {
	/** The answer that replaces the handler's, or null. */
	first: Response | null;
	/** Whether a decoy or a block answered: such a request is no traffic of the app. */
	answered: boolean;
	/** What to send once the handler answered. */
	after(response: Response): Response;
}

/**
 * The decoys of one `withAutter`. Trails and blocks live in the isolate: a
 * planted credential is recognised in every isolate, a block holds in the
 * ones that saw the client give itself away. Never throws.
 */
export function edgeDecoys(): (
	request: Request,
	options: boolean | EdgeDecoyOptions | undefined,
	apiKey: string | undefined,
	env: unknown,
	record: (event: DecoyEvent) => void,
) => Promise<EdgeDecoyVisit | null> {
	let engine: DecoyEngine | null = null;
	return async (request, options, apiKey, env, record) => {
		if (!options) return null;
		try {
			const { beforeHandler, clientAddress, ...rules }: EdgeDecoyOptions = options === true ? {} : options;
			const secret = edgeSecret(options, apiKey, env);
			if (!secret || secret.length < DECOY_SECRET_MIN_LENGTH) return null;
			if (/^(?:off|0|false)$/i.test(variable(env, "AUTTER_DECOYS")?.trim() ?? "")) return null;
			engine ??= new DecoyEngine(rules, variable(env, "AUTTER_DEFENCE"), variable(env, "AUTTER_DECOY_TRAP"));
			const current = engine;
			const plan: DecoyPlan | null = current.plan(viewOf(request, env, clientAddress), newId);
			if (!plan) return null;
			const signed = await signAll(secret, plan.texts);
			const more = current.credentialText(plan, signed);
			const also = more ? await signAll(secret, [more]) : null;
			const sign: DecoySigner = (text) => (text === more && also ? also(text) : signed(text));
			const { events, deny } = current.begin(plan, sign);
			events.forEach(record);
			const visit: EdgeDecoyVisit = { first: null, answered: false, after: (response) => response };
			const decoy = (): Response | null => {
				const served = current.answer(plan, sign);
				served?.events.forEach(record);
				if (served) visit.answered = true;
				return served ? toResponse(request, served.answer) : null;
			};
			if (deny) visit.answered = true;
			visit.first = deny ? toResponse(request, deny) : beforeHandler ? decoy() : null;
			visit.after = (response) => {
				try {
					return response.status === 404 && !beforeHandler ? (decoy() ?? response) : response;
				} catch {
					return response;
				}
			};
			return visit;
		} catch {
			return null; // the app answers as if there were no decoys
		}
	};
}

type EdgeGate<Options> = (
	request: Request,
	options: Options | undefined,
	secret: string | undefined,
	env: unknown,
	record: (event: DecoyEvent) => void,
) => Promise<Response | null>;

interface EdgeRules {
	check(request: DecoyRequest): { event: DecoyEvent | null; deny: DecoyAnswer | null; clientText: string } | null;
}

/** The rules of one `withAutter`, kept per isolate: the answer that turns this request away, or null. Never throws. */
function edgeGate<Options extends { clientAddress?: EdgeDecoyOptions["clientAddress"] }>(
	build: (options: Options, env: unknown, request: Request) => EdgeRules,
	prefix: string,
): EdgeGate<Options> {
	let rules: EdgeRules | null = null;
	return async (request, options, secret, env, record) => {
		if (!options) return null;
		try {
			rules ??= build(options, env, request);
			const denied = rules.check(viewOf(request, env, options.clientAddress));
			if (!denied) return null;
			if (denied.event) {
				const signed =
					denied.clientText && secret && secret.length >= DECOY_SECRET_MIN_LENGTH ? await signAll(secret, [denied.clientText]) : null;
				record(withClient(denied.event, signed?.(denied.clientText) ?? "", prefix));
			}
			return denied.deny ? toResponse(request, denied.deny) : null;
		} catch {
			return null; // the app answers as if there were no rules
		}
	};
}

export const edgeRateLimit = (): EdgeGate<EdgeRateLimitOptions> =>
	edgeGate((options, env) => new RateLimiter(options, variable(env, "AUTTER_RATE_LIMIT")), "autter.rate_limit");

/** Cloudflare Workers and Vercel say themselves which country a visitor is in. */
export const edgeAccessRules = (): EdgeGate<EdgeAccessRuleOptions> =>
	edgeGate((options, env, request) => {
		const host = (request as { cf?: unknown }).cf ? "cloudflare" : variable(env, "VERCEL") ? "vercel" : undefined;
		return new AccessRules({ ...options, ...(options.countryFrom || !host ? {} : { countryFrom: host }) }, variable(env, "AUTTER_ACCESS_RULES"));
	}, "autter.access");

/** `clientAddress` as for decoys: only needed outside Cloudflare Workers and Vercel. */
export type EdgeAttackDetectionOptions = AttackDetectionOptions<Request>;

type AtEnd = (status: number, route: string | null) => Record<string, string | boolean>;

/** The attributes a request's summary gets when it ends. Never throws. */
export function edgeAttackSignals(): (
	request: Request,
	options: boolean | EdgeAttackDetectionOptions | undefined,
	secret: string | undefined,
	env: unknown,
) => Promise<AtEnd | null> {
	let signals: AttackSignals | null = null;
	let warned = false;
	return async (request, options, secret, env) => {
		if (!options) return null;
		try {
			const { clientAddress, ...rules }: EdgeAttackDetectionOptions = options === true ? {} : options;
			signals ??= new AttackSignals(rules, variable(env, "AUTTER_ATTACK_DETECTION"));
			const seen = signals.see(viewOf(request, env, clientAddress));
			if (!seen) return null;
			const usable = secret && secret.length >= DECOY_SECRET_MIN_LENGTH ? secret : null;
			if (!usable && !warned) {
				warned = true;
				console.warn(
					`[autter-runtime-edge] attack detection is off: it needs the ingest key or AUTTER_DECOY_SECRET (at least ${DECOY_SECRET_MIN_LENGTH} characters)`,
				);
			}
			const hash = usable && seen.clientText ? (await signAll(usable, [seen.clientText]))(seen.clientText) : "";
			return (status, route) => attackAttributes(seen, hash, { status, route });
		} catch {
			return null; // the summary is sent without them
		}
	};
}
