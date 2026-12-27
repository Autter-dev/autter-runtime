import { compileAddresses } from "./address-list.js";
import { hasForwardedAddress, whyUnblockable, type DecoyEvent, type DecoyRequest } from "./decoy-engine.js";
import { cleanPath, decoyClientText, type DecoyAnswer } from "./decoys.js";
import { defenceMode, type DefenceMode } from "./defence.js";
import { normalizeClientIp } from "./client-ip.js";
import { BurstLimiter } from "./handled.js";
import { compileIgnore } from "./request.js";

/**
 * Limits how many requests one visitor makes in a minute, over the whole app
 * and on single paths. Counts live in the process: with four processes a
 * visitor gets up to four times the number.
 */
export interface RateLimitOptions {
	/** Requests a minute from one address, over every path. Unset: no overall limit. */
	perMinute?: number;
	/** Requests a minute from one address on a path glob (`*` = one segment, `**` = any depth), each counted by itself. */
	paths?: Record<string, number>;
	/**
	 * "watch" (default) records who would have been limited, "block" answers
	 * 429, "off" does nothing. `AUTTER_RATE_LIMIT=off` (or `watch`) overrides
	 * this without a code change.
	 */
	respond?: DefenceMode;
	/** Addresses and CIDR ranges that are never limited. */
	allow?: string[];
	/** Path globs that are neither counted nor limited, e.g. `/assets/**`. */
	ignore?: string[];
}

export interface RateLimited {
	event: DecoyEvent | null;
	/** Set in "block" mode. */
	deny: DecoyAnswer | null;
	/** Sign this and pass the hash to `withClient`, so the record can be tied to the client's decoys. */
	clientText: string;
}

const MINUTE = 60_000;
/** Past this the client seen longest ago is forgotten, which only lets it start again. */
const MAX_COUNTS = 20_000;

interface Count {
	start: number;
	now: number;
	before: number;
}

/** One IPv6 customer holds a whole /64, so its addresses count as one visitor. */
function visitorOf(ip: string): string {
	if (!ip.includes(":")) return ip;
	const [head = "", tail] = ip.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const all = tail === undefined ? left : [...left, ...new Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
	return `${all.slice(0, 4).join(":")}::/64`;
}

export class RateLimiter {
	readonly mode: DefenceMode;
	private readonly limits: Array<{ path: string; perMinute: number; matches: (path: string) => boolean }> = [];
	private readonly counts = new Map<string, Count>();
	private readonly allowed: (ip: string) => boolean;
	private readonly ignored: (path: string) => boolean;
	private readonly perClient = new BurstLimiter(1, MINUTE);
	/** Many addresses at once must not become as many records. */
	private readonly records = new BurstLimiter(30, 2000);
	private warned = false;

	constructor(options: RateLimitOptions = {}, env?: string) {
		this.mode = defenceMode(options.respond, env);
		this.allowed = compileAddresses(options.allow, (entry) =>
			console.warn(`[autter-runtime] rate limits: "${entry}" in allow is not an address or CIDR range`),
		);
		this.ignored = compileIgnore(options.ignore?.map((glob) => glob.toLowerCase()));
		const add = (path: string, perMinute: number, matches: (path: string) => boolean) => {
			if (Number.isFinite(perMinute) && perMinute >= 1) this.limits.push({ path, perMinute: Math.floor(perMinute), matches });
			else console.warn(`[autter-runtime] rate limits: ${path || "perMinute"} needs a number of at least 1; it has no limit`);
		};
		for (const [glob, perMinute] of Object.entries(options.paths ?? {})) add(glob, perMinute, compileIgnore([glob.toLowerCase()]));
		if (options.perMinute !== undefined) add("", options.perMinute, () => true);
	}

	/** Counts this request. Null when it is within every limit. */
	check(request: DecoyRequest, now = Date.now()): RateLimited | null {
		if (this.mode === "off" || !this.limits.length || request.method === "OPTIONS") return null;
		// Lower case and decoded, so `/API/login` and `/api//login` are not ways around a limit.
		const path = (cleanPath(request.url) ?? request.url.split(/[?#]/)[0] ?? "/").toLowerCase();
		if (this.ignored(path)) return null;
		const limits = this.limits.filter((limit) => limit.matches(path));
		if (!limits.length) return null;
		const address = request.address ? normalizeClientIp(request.address) : null;
		if (!address || whyUnblockable(request, address, this.allowed)) {
			this.warnUnknown(request, address);
			return null;
		}
		const visitor = visitorOf(address);
		const counts = limits.map((limit) => ({ limit, count: this.countOf(`${limit.path}|${visitor}`, now) }));
		const over = counts.find(({ limit, count }) => count.before * (1 - (now - count.start) / MINUTE) + count.now >= limit.perMinute);
		if (!over) {
			for (const { count } of counts) count.now += 1;
			return null;
		}
		const { limit, count } = over;
		const block = this.mode === "block";
		const repeated = this.perClient.take(`${limit.path}|${visitor}`, "limited", now);
		const clientText = decoyClientText(address);
		const record = repeated >= 0 && this.records.take("records", "limited", now) >= 0;
		return {
			clientText,
			event: record
				? {
						message: `${block ? "Limited" : "Would have limited"} a client over ${limit.perMinute} requests a minute${limit.path ? ` on ${limit.path}` : ""}`,
						attributes: {
							"autter.event.type": "rate_limit",
							"autter.rate_limit.action": block ? "limited" : "would_limit",
							"autter.rate_limit.path": limit.path || "*",
							"autter.rate_limit.per_minute": limit.perMinute,
							...(repeated ? { "autter.rate_limit.repeated": repeated } : {}),
						},
					}
				: null,
			deny: block
				? {
						status: 429,
						headers: {
							"cache-control": "no-store",
							"content-type": "text/plain; charset=utf-8",
							"retry-after": String(Math.max(1, Math.ceil((count.start + MINUTE - now) / 1000))),
						},
						body: "Too many requests\n",
					}
				: null,
		};
	}

	private countOf(key: string, now: number): Count {
		const start = Math.floor(now / MINUTE) * MINUTE;
		let count = this.counts.get(key);
		this.counts.delete(key);
		if (!count) count = { start, now: 0, before: 0 };
		else if (count.start !== start) count = { start, now: 0, before: count.start === start - MINUTE ? count.now : 0 };
		this.counts.set(key, count);
		if (this.counts.size > MAX_COUNTS) this.counts.delete(this.counts.keys().next().value as string);
		return count;
	}

	/** An app that sees its proxy instead of its visitors has no limits, and nothing else would say so. */
	private warnUnknown(request: DecoyRequest, address: string | null): void {
		if (this.warned || (address && (this.allowed(address) || !hasForwardedAddress(request)))) return;
		this.warned = true;
		console.warn(
			"[autter-runtime] rate limits: the visitor's own address is unknown, so nobody is limited. Set your framework's proxy setting, or clientAddress",
		);
	}
}

/** The event with the client's keyed hash under `<prefix>.client`, when there is a secret to make one. */
export const withClient = (event: DecoyEvent, hash: string, prefix = "autter.rate_limit"): DecoyEvent =>
	hash ? { ...event, attributes: { ...event.attributes, [`${prefix}.client`]: hash.slice(0, 32) } } : event;
