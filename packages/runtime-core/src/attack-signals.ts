import { compileAddresses } from "./address-list.js";
import { normalizeClientIp } from "./client-ip.js";
import { hasForwardedAddress, whyUnblockable, type DecoyRequest } from "./decoy-engine.js";
import { cleanPath, decoyClientText } from "./decoys.js";
import { compileIgnore, normalizeRoutePath } from "./request.js";

export interface AttackDetectionOptions<R = unknown> {
	/** Paths of your own that check a password or code: `*` = one segment, `**` = any depth. Added to the built-in list. */
	signInPaths?: string[];
	/** Addresses and CIDR ranges to leave out: your office, your own security scanner. */
	allow?: string[];
	/**
	 * The visitor's address, when the framework doesn't resolve it. Read it from
	 * what your host sets itself: a visitor can send any other header.
	 */
	clientAddress?: (request: R) => string | null | undefined;
}

/** What is known about a request when it starts. */
export interface SeenRequest {
	/** Sign this (HMAC-SHA256, hex) for the visitor's ID. "" when the address can't be trusted. */
	clientText: string;
	/** @internal */
	signIn: boolean;
	/** @internal */
	path: string;
}

/** The usual sign-in routes, under at most four folders. */
const SIGN_IN = new RegExp(
	"^(?:/[\\w.-]{1,40}){0,4}/(?:" +
		"(?:log|sign)[-_]?in(?:/(?:email|password|credentials|local|username|phone))?" +
		"|authenticate|auth/(?:local|password|token|callback/credentials)|oauth2?/token|(?:verify|check)[-_](?:otp|code|password)" +
		")/?$",
	"i",
);

/** `*`, `/*`, `/(.*)`, `/*splat`, `/{*splat}`: a route that only catches what no other did. */
const CATCH_ALL = /^\/?(?:\*[\w.]*|\(\.\*\)|\{\/?\*[\w.]*\}|:[\w.]+(?:\(\.\*\)|\*))\/?$/;

const isOff = (value: string | undefined): boolean => /^(?:off|0|false)$/i.test(value?.trim() ?? "");

/**
 * What a request summary says about its sender, so that Autter can tell a
 * visitor who is probing the app from one who is using it. Off by default:
 * with it on, requests of ordinary visitors can be told apart too.
 *
 * The ID is the hash decoys, rate limits and injection records already carry.
 * An address that may be a proxy's gives no ID: everybody behind it would look
 * like one attacker.
 */
export class AttackSignals {
	readonly enabled: boolean;
	private readonly allowed: (ip: string) => boolean;
	private readonly ownSignIn: (path: string) => boolean;
	private warned = false;

	constructor(options: Pick<AttackDetectionOptions, "signInPaths" | "allow"> = {}, env?: string) {
		this.enabled = !isOff(env);
		this.allowed = compileAddresses(options.allow, (entry) =>
			console.warn(`[autter-runtime] attack detection: "${entry}" in allow is not an address or CIDR range`),
		);
		this.ownSignIn = compileIgnore(options.signInPaths?.map((glob) => glob.toLowerCase()));
	}

	/** Null when nothing is to be recorded: turned off, or an address you trust. */
	see(request: DecoyRequest): SeenRequest | null {
		if (!this.enabled) return null;
		const address = request.address ? normalizeClientIp(request.address) : null;
		if (address && this.allowed(address)) return null;
		const known = address !== null && whyUnblockable(request, address, this.allowed) === null;
		if (!known) this.warnUnknown(request);
		const path = (cleanPath(request.url) ?? request.url.split(/[?#]/)[0]) || "/";
		return {
			clientText: known ? decoyClientText(address) : "",
			signIn: !/^(?:GET|HEAD|OPTIONS)$/i.test(request.method) && (SIGN_IN.test(path) || this.ownSignIn(path.toLowerCase())),
			path,
		};
	}

	/** An app that sees its proxy instead of its visitors detects nothing, and nothing else would say so. */
	private warnUnknown(request: DecoyRequest): void {
		if (this.warned || (request.address && !hasForwardedAddress(request))) return;
		this.warned = true;
		console.warn(
			"[autter-runtime] attack detection: the visitor's own address is unknown, so attacks can't be told from other traffic. Set your framework's proxy setting, or clientAddress",
		);
	}
}

/**
 * The attributes of a finished request. `route` is the route the app matched,
 * null when it matched none or the framework doesn't say.
 */
export function attackAttributes(
	seen: SeenRequest,
	hash: string,
	response: { status: number; route: string | null },
): Record<string, string | boolean> {
	const { status, route } = response;
	const caught = route !== null && CATCH_ALL.test(route);
	return {
		...(hash && seen.clientText ? { "autter.visitor": hash.slice(0, 32) } : {}),
		...(status === 404 && (route === null || caught) ? { "autter.request.unmatched": true } : {}),
		// `http.route` is the same for every path a catch-all answers.
		...(status === 404 && caught ? { "autter.request.path": normalizeRoutePath(seen.path) } : {}),
		...(seen.signIn ? { "autter.request.auth": true } : {}),
	};
}
