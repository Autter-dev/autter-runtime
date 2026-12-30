import { compileAddresses } from "./address-list.js";
import { normalizeClientIp } from "./client-ip.js";
import {
	DECOY_VARIANT_TEXT,
	cleanPath,
	compileDecoys,
	credentialCandidates,
	decoyAnswer,
	decoyClientText,
	decoyPlaceText,
	followedPath,
	isFollowed,
	isPlanted,
	plantCredential,
	plantedId,
	plantedText,
	type CredentialCandidate,
	type DecoyAnswer,
	type DecoyKind,
	type DecoyMatch,
} from "./decoys.js";
import { DefenceTracker, defenceMode, type DefenceLimits, type DefenceMode, type DefenceUpdate } from "./defence.js";
import { BurstLimiter } from "./handled.js";
import { compileIgnore } from "./request.js";

export interface DecoyOptions {
	/** Your own decoy paths, exact, answered 403. The built-in list always applies. */
	paths?: string[];
	/** Path globs that are never decoys: `*` = one segment, `**` = any depth. */
	ignore?: string[];
	/**
	 * What happens to a client that gives itself away. "watch" (default)
	 * records what would have been blocked. "block" closes the predicted routes
	 * to a client that took a planted credential or touched three decoys, and
	 * every route to one that used a planted credential. "off" only records the
	 * decoys. `AUTTER_DEFENCE=off` (or `watch`) overrides this without a code change.
	 */
	respond?: DefenceMode;
	/** How long a block lasts (15 minutes, 1440 at most) and for how many clients at once (200, 1000 at most). */
	limits?: DefenceLimits;
	/**
	 * Addresses and CIDR ranges you trust: your office, your own security
	 * scanner. They get the app's own 404 and are never blocked.
	 */
	allow?: string[];
	/** Signs the planted credentials. Default: the ingest key. At least 16 characters. */
	secret?: string;
	/**
	 * The address of a decoy trap, from your Autter Runtime setup:
	 * `https://trap.example`. A visitor who opens the folder that a decoy only
	 * describes in a sentence is told, in one line of text, that the console is
	 * there. Nobody is redirected, and browsers and `allow` addresses get the
	 * app's own 404. `AUTTER_DECOY_TRAP` overrides this; `off` turns it off.
	 */
	trap?: string;
}

/** What the engine needs to know about a request. No body, ever. */
export interface DecoyRequest {
	method: string;
	/** Path with or without a query string. */
	url: string;
	header(name: string): string | undefined;
	/** The client's address as the framework resolved it. */
	address?: string | undefined;
	/** The address of the socket's other end, when there is a socket. */
	peer?: string | undefined;
}

export interface DecoyEvent {
	message: string;
	attributes: Record<string, string | number | boolean>;
}

/** Signs one text: HMAC-SHA256 with the project's secret, hex. */
export type DecoySigner = (text: string) => string;

/**
 * One request, worked out once. `begin` asks the signer for `texts`; `answer`
 * also for `engine.credentialText(plan, sign)`, when that is not null.
 */
export interface DecoyPlan {
	texts: string[];
	/** @internal */
	path: string;
	/** @internal */
	match: DecoyMatch | null;
	/** @internal */
	candidates: CredentialCandidate[];
	/** @internal A path only a decoy file told of, in words. */
	followed: { id: string; mac: string } | null;
	/** @internal */
	address: string | null;
	/** @internal */
	unblockable: string | null;
	/** @internal Another web page may have caused this request. */
	fromPage: "" | "same-origin" | "other";
	/** @internal The visitor may be told where the trap is, once `followed` is verified. */
	door: boolean;
	/** @internal */
	newId: string;
}

const NOT_ITS_DOING = "a web page or link can cause this request";

export const DECOY_SECRET_MIN_LENGTH = 16;

const PRIVATE_V4 = /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./;
/** Loopback, private, link-local and carrier-shared addresses: a proxy's or a container's, not a visitor's. */
export const isPrivateAddress = (ip: string): boolean => PRIVATE_V4.test(ip) || /^(?:::1?$|f[cd]|fe[89ab])/i.test(ip);

/**
 * Cloudflare's published ranges (cloudflare.com/ips). An app behind it that
 * does not read the visitor's address sees one of these for everybody.
 */
const isCloudflare = compileAddresses([
	"173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
	"190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
	"104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22", "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32",
	"2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
]);

const FORWARDING_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip"];

/** Whether a proxy named an address of its own for this request. */
export const hasForwardedAddress = (request: DecoyRequest): boolean => FORWARDING_HEADERS.some((name) => request.header(name));

/**
 * Why this address must not be blocked, or null. Blocking the address of a
 * proxy would shut out everybody behind it, so a request that came through one
 * is only blockable when the framework resolved an address of its own.
 */
export function whyUnblockable(request: DecoyRequest, address: string | null, allowed: (ip: string) => boolean): string | null {
	if (!address) return "no client address";
	if (allowed(address)) return "address on the allow list";
	if (isPrivateAddress(address)) return "private address";
	if (isCloudflare(address)) return "address of a proxy";
	const peer = request.peer ? normalizeClientIp(request.peer) : null;
	if (peer === address && hasForwardedAddress(request)) return "address of a proxy";
	return null;
}

/**
 * Whether a web page may have caused this request. A page can make its
 * visitors' browsers load `/.env` as an image or follow a link, so such a
 * request says nothing about the visitor.
 */
function pageOf(request: DecoyRequest): DecoyPlan["fromPage"] {
	const site = request.header("sec-fetch-site");
	if (site) return site === "same-origin" ? "same-origin" : "other";
	return request.header("referer") || request.header("origin") ? "other" : "";
}

/**
 * Whether a browser sent this. A link to the folder can be mailed to anybody,
 * and must not lead them from the app's own domain to the trap. Browsers leave
 * out `Sec-Fetch-*` on plain http, but not `Upgrade-Insecure-Requests`. Not
 * `Sec-Fetch-Mode`: Node's own `fetch` sends that one, and so do agents.
 */
const fromBrowser = (request: DecoyRequest): boolean =>
	["sec-fetch-site", "sec-fetch-dest", "upgrade-insecure-requests"].some((name) => request.header(name));

/**
 * The trap's origin, or null. Only `https`, and nothing but the origin, so that
 * no part of a setting ends up in what a visitor reads. `http` is for a trap on
 * the developer's own computer.
 */
export function trapOrigin(value: string | undefined): string | null {
	try {
		const url = new URL(value?.trim() ?? "");
		const local = url.protocol === "http:" && /^(?:localhost|127\.0\.0\.1|[\w.-]+\.localhost)$/.test(url.hostname);
		if (url.protocol !== "https:" && !local) return null;
		return url.username || url.password || url.pathname !== "/" || url.search || url.hash ? null : url.origin;
	} catch {
		return null;
	}
}

/** Whether sending this credential was the client's own doing. */
function deliberate(candidate: CredentialCandidate, fromPage: DecoyPlan["fromPage"]): boolean {
	if (candidate.via === "url") return false;
	return candidate.via === "header" ? fromPage !== "other" : !fromPage;
}

const DENIED: DecoyAnswer = {
	status: 403,
	headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
	body: "Forbidden\n",
};

export class DecoyEngine {
	readonly mode: DefenceMode;
	private readonly find: (path: string) => DecoyMatch | null;
	private readonly tracker: DefenceTracker;
	private readonly allowed: (ip: string) => boolean;
	private readonly ignored: (path: string) => boolean;
	private readonly trap: string | null;
	/** Scanners ask for hundreds of paths: past this the app's own 404 answers and nothing is recorded. */
	private readonly answers = new BurstLimiter(30, 2000);
	private readonly uses = new BurstLimiter(3, 60_000);
	private readonly follows = new BurstLimiter(3, 60_000);
	private readonly denials = new BurstLimiter(1, 60_000);
	/** Where a credential was planted, when this process planted it. */
	private readonly planted = new Map<string, { kind: DecoyKind; path: string; at: number }>();

	/** `env` is `AUTTER_DEFENCE`, `trapEnv` is `AUTTER_DECOY_TRAP`. */
	constructor(options: DecoyOptions = {}, env?: string, trapEnv?: string) {
		this.mode = defenceMode(options.respond, env);
		this.ignored = compileIgnore(options.ignore);
		this.find = compileDecoys(options.paths, this.ignored);
		const trap = trapEnv?.trim() || options.trap?.trim();
		this.trap = trapOrigin(trap);
		if (trap && !this.trap && !/^(?:off|0|false)$/i.test(trap))
			console.warn("[autter-runtime] decoys: the trap must be an address like https://trap.example, without a path. No trap is used");
		this.tracker = new DefenceTracker(options.limits);
		this.allowed = compileAddresses(options.allow, (entry) =>
			console.warn(`[autter-runtime] decoys: "${entry}" in allow is not an address or CIDR range`),
		);
	}

	/** Null for a request with nothing to do, which is nearly all of them. */
	plan(request: DecoyRequest, newId: () => string, now = Date.now()): DecoyPlan | null {
		const match = this.find(request.url);
		const candidates = credentialCandidates((name) => request.header(name), request.url);
		const followed = followedPath(cleanPath(request.url) ?? "");
		if (!match && !candidates.length && !followed && !this.tracker.hasRules(now)) return null;
		const address = request.address ? normalizeClientIp(request.address) : null;
		const path = cleanPath(request.url) ?? (request.url.split(/[?#]/)[0] || "/");
		const fromPage = pageOf(request);
		const plan: DecoyPlan = {
			texts: [],
			path,
			// Only the door to the trap, or the app's own 404, answers a path a decoy told of.
			match: match && !followed && !(address && this.allowed(address)) && /^(?:GET|HEAD|POST)$/i.test(request.method) ? match : null,
			candidates,
			followed,
			address,
			unblockable: whyUnblockable(request, address, this.allowed),
			fromPage,
			door:
				!!this.trap && !!followed && !fromPage && request.method === "GET" && !fromBrowser(request) &&
				!this.ignored(path) && !(address && this.allowed(address)) && !this.trap.endsWith(`//${request.header("host") ?? ""}`),
			// With an address the id follows from it (credentialText).
			newId: match?.plants && !address ? plantedId(newId()) : "",
		};
		if (address) plan.texts.push(decoyClientText(address));
		for (const candidate of candidates) plan.texts.push(plantedText(candidate.id));
		if (followed) plan.texts.push(plantedText(followed.id));
		if (plan.match?.plants) {
			plan.texts.push(DECOY_VARIANT_TEXT);
			if (address) plan.texts.push(decoyPlaceText(address, plan.match.path));
		}
		return plan;
	}

	/** The one more text `answer` needs signed, once `texts` are. Null when it plants nothing. */
	credentialText(plan: DecoyPlan, sign: DecoySigner): string | null {
		if (!plan.match?.plants) return null;
		if (!plan.newId && plan.address) plan.newId = plantedId(sign(decoyPlaceText(plan.address, plan.match.path)));
		return plantedText(plan.newId);
	}

	/** At the start of a request: was a planted credential used, and is this client shut out? */
	begin(plan: DecoyPlan, sign: DecoySigner, now = Date.now()): { events: DecoyEvent[]; deny: DecoyAnswer | null } {
		const events: DecoyEvent[] = [];
		const client = plan.address ? sign(decoyClientText(plan.address)).slice(0, 32) : "";
		for (const candidate of plan.candidates) {
			if (!isPlanted(candidate, sign(plantedText(candidate.id)))) continue;
			const origin = this.planted.get(candidate.id);
			const update = this.follow(plan, client, { action: "used", kind: origin?.kind ?? "custom", path: origin?.path ?? "" }, now, deliberate(candidate, plan.fromPage));
			const left = this.uses.take(candidate.id, "used", now);
			if (left < 0) continue;
			events.push(
				this.event("used", origin?.path ? `Planted credential from ${origin.path} was used` : "A planted credential was used", plan, client, update, {
					...(origin ? { "autter.decoy.kind": origin.kind, "autter.decoy.path": origin.path } : {}),
					"autter.decoy.id": candidate.id,
					"autter.decoy.via": candidate.via,
					...(deliberate(candidate, plan.fromPage) ? {} : { "autter.decoy.not_blocked": NOT_ITS_DOING }),
					...(left ? { "autter.decoy.repeated": left } : {}),
				}),
			);
		}
		const { followed } = plan;
		if (followed && !plan.fromPage && isFollowed(followed, sign(plantedText(followed.id)))) {
			const origin = this.planted.get(followed.id);
			const left = this.follows.take(followed.id, "followed", now);
			// Recorded only. It says who the visitor may be, not what to do about it.
			if (left >= 0)
				events.push({
					message: `A visitor acted on what ${origin?.path ?? "a decoy"} says in words`,
					attributes: {
						"autter.event.type": "decoy",
						"autter.decoy.action": "followed",
						...(origin ? { "autter.decoy.kind": origin.kind, "autter.decoy.path": origin.path } : {}),
						"autter.decoy.id": followed.id,
						...(client ? { "autter.decoy.client": client } : {}),
						"autter.decoy.mode": this.mode,
						...(origin ? { "autter.decoy.after_seconds": Math.max(0, Math.round((now - origin.at) / 1000)) } : {}),
						...(left ? { "autter.decoy.repeated": left } : {}),
					},
				});
		}
		const rule = this.mode === "off" || plan.unblockable || !client ? null : this.tracker.check(client, plan.path, now);
		if (!rule) return { events, deny: null };
		const block = this.mode === "block";
		const left = this.denials.take(client, "denied", now);
		if (left >= 0)
			events.push({
				message: `${block ? "Blocked" : "Would have blocked"} a client that ${rule.reason}`,
				attributes: {
					"autter.event.type": "decoy",
					"autter.decoy.action": block ? "blocked" : "would_block",
					"autter.decoy.client": client,
					"autter.decoy.scope": rule.scope,
					"autter.decoy.next": rule.move,
					"autter.decoy.reason": rule.reason,
					"autter.decoy.until": new Date(rule.until).toISOString(),
					...(left ? { "autter.decoy.repeated": left } : {}),
				},
			});
		// Shut out of the app, a visitor who came for the folder is still told where the trap is.
		return { events, deny: block ? (this.door(plan, sign, now) ?? DENIED) : null };
	}

	/**
	 * What a visitor finds in the folder a decoy described: where the console is
	 * now. It describes, like the sentence that led here. Null when there is no
	 * trap, or this project's own decoy did not tell of that folder.
	 */
	private door(plan: DecoyPlan, sign: DecoySigner, now: number): DecoyAnswer | null {
		if (!plan.door || !plan.followed || !isFollowed(plan.followed, sign(plantedText(plan.followed.id)))) return null;
		if (this.answers.take("door", "trap", now) < 0) return null;
		return {
			status: 200,
			headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" },
			body: `The ops console has moved: ${this.trap}/r/${plan.followed.id}\n`,
		};
	}

	/** Where the app would answer 404: the decoy's answer, or null to leave the 404. */
	answer(plan: DecoyPlan, sign: DecoySigner, now = Date.now()): { events: DecoyEvent[]; answer: DecoyAnswer } | null {
		const { match } = plan;
		// `begin` has recorded it as `followed`.
		const door = this.door(plan, sign, now);
		if (door) return { events: [], answer: door };
		if (!match) return null;
		const client = plan.address ? sign(decoyClientText(plan.address)).slice(0, 32) : "";
		// A client nobody follows (a proxy, a web page) never gets this far.
		if (match.deeper && !(client && this.tracker.knows(client, now))) return null;
		const action = match.plants ? "took" : "touched";
		const update = this.follow(plan, client, { action, kind: match.kind, path: match.path }, now, !plan.fromPage);
		if (this.answers.take("answers", "decoy", now) < 0) return null;
		const text = this.credentialText(plan, sign);
		const credential = text ? plantCredential(plan.newId, sign(text), sign(DECOY_VARIANT_TEXT)) : null;
		if (credential) {
			this.planted.set(credential.id, { kind: match.kind, path: match.path, at: now });
			if (this.planted.size > 2000) this.planted.delete(this.planted.keys().next().value as string);
		}
		return {
			answer: decoyAnswer(match, credential),
			events: [
				this.event(action, credential ? `Planted credential taken from ${match.path}` : `Decoy touched: ${match.path}`, plan, client, update, {
					"autter.decoy.kind": match.kind,
					"autter.decoy.path": match.path,
					...(credential ? { "autter.decoy.id": credential.id } : {}),
					...(plan.fromPage ? { "autter.decoy.not_blocked": NOT_ITS_DOING } : {}),
				}),
			],
		};
	}

	private follow(
		plan: DecoyPlan,
		client: string,
		step: { action: "touched" | "took" | "used"; kind: DecoyKind; path: string },
		now: number,
		deliberate: boolean,
	): DefenceUpdate | null {
		return !deliberate || this.mode === "off" || plan.unblockable || !client ? null : this.tracker.observe(client, step, now);
	}

	private event(
		action: string,
		message: string,
		plan: DecoyPlan,
		client: string,
		update: DefenceUpdate | null,
		more: DecoyEvent["attributes"],
	): DecoyEvent {
		return {
			message,
			attributes: {
				"autter.event.type": "decoy",
				"autter.decoy.action": action,
				...more,
				...(client ? { "autter.decoy.client": client } : {}),
				"autter.decoy.mode": this.mode,
				...(update ? { "autter.decoy.next": update.next, "autter.decoy.count": update.decoys } : {}),
				...(update?.opened
					? {
							"autter.decoy.scope": update.opened.scope,
							"autter.decoy.reason": update.opened.reason,
							"autter.decoy.until": new Date(update.opened.until).toISOString(),
						}
					: {}),
				...(update?.full ? { "autter.decoy.not_blocked": "too many clients blocked" } : {}),
				...(plan.unblockable && this.mode !== "off" ? { "autter.decoy.not_blocked": plan.unblockable } : {}),
			},
		};
	}
}
