import { compileAddresses } from "./address-list.js";
import { normalizeClientIp } from "./client-ip.js";
import { whyUnblockable, type DecoyEvent, type DecoyRequest } from "./decoy-engine.js";
import { cleanPath, decoyClientText, type DecoyAnswer } from "./decoys.js";
import { defenceMode, type DefenceMode } from "./defence.js";
import { BurstLimiter } from "./handled.js";
import { compileIgnore } from "./request.js";

/**
 * Turns away requests by the bot that sends them or the country they come
 * from. Bots say who they are in their user agent, so these rules stop the
 * ones that are honest about it; "fake" catches one that claims to be a
 * search engine and is not. Countries come from the host in front of the app.
 */

/**
 * - `ai-training`: crawlers that collect pages to train models (GPTBot, CCBot, ClaudeBot…).
 * - `ai-assistants`: fetch a page because a person asked an assistant about it, or for AI search.
 * - `search`: Googlebot, Bingbot and other search engines. Blocking them removes you from search.
 * - `seo`: link and ranking tools (AhrefsBot, SemrushBot…).
 * - `scanners`: vulnerability scanners that say so (sqlmap, Nuclei, Nikto…).
 * - `tools`: curl, python-requests and other HTTP libraries. Your own scripts and API clients use these too.
 * - `fake`: says it is a search engine but its address belongs to somebody else. Node only: it needs DNS.
 */
export type BotKind = "ai-training" | "ai-assistants" | "search" | "seo" | "scanners" | "tools" | "fake";

export type CountrySource = "cloudflare" | "vercel" | "cloudfront" | "fastly";

export interface AccessRuleOptions {
	/** Kinds of bots to turn away. */
	bots?: readonly BotKind[];
	/** More bots to turn away, by a piece of their user agent (3 characters or more, any case). */
	userAgents?: readonly string[];
	/** Countries to turn away: ISO codes (`"KP"`), or `"T1"` for Tor behind Cloudflare. */
	blockCountries?: readonly string[];
	/** Turn away every known country but these. A request whose country is unknown gets through. */
	onlyCountries?: readonly string[];
	/**
	 * The host in front of your app that says which country a visitor is in,
	 * or a function that reads it. Needed for country rules on Node: anyone who
	 * reaches the app without passing that host can write the header themselves.
	 */
	countryFrom?: CountrySource | ((header: (name: string) => string | undefined) => string | null | undefined);
	/** Path globs the rules apply to. Default: every path. `/robots.txt` and certificate checks are always open. */
	paths?: readonly string[];
	/** Path globs the rules never apply to, e.g. `/api/webhooks/**`. */
	ignore?: readonly string[];
	/** Addresses and CIDR ranges that are never turned away. */
	allow?: readonly string[];
	/**
	 * "watch" (default) records who would have been turned away, "block" answers
	 * 403, "off" does nothing. `AUTTER_ACCESS_RULES=off` (or `watch`) overrides
	 * this without a code change.
	 */
	respond?: DefenceMode;
}

/**
 * Whether an address belongs to the search engine it claims to be. Null while
 * that is not known: the request then gets through.
 */
export type SearchEngineCheck = (domains: readonly string[], address: string) => boolean | null;

type Named = readonly [match: string, name?: string];

/** Pieces of user agents, lower case. The first match names the bot. */
const BOTS: ReadonlyArray<readonly [Exclude<BotKind, "fake">, readonly Named[]]> = [
	[
		"scanners",
		[
			["sqlmap"], ["nikto"], ["nuclei"], ["wpscan"], ["acunetix"], ["nessus"], ["openvas"], ["masscan"], ["zgrab"], ["nmap scripting engine", "nmap"],
			["gobuster"], ["dirbuster"], ["feroxbuster"], ["fuzz faster u fool", "ffuf"], ["wfuzz"], ["whatweb"], ["httpx - open-source", "httpx scanner"],
			["censysinspect", "censys"], ["expanse, a palo alto", "expanse"], ["netsystemsresearch"], ["internetmeasurement"], ["l9explore"], ["l9tcpid"], ["jaeles"], ["commix"],
		],
	],
	[
		"ai-assistants",
		[
			["chatgpt-user"], ["oai-searchbot"], ["claude-user"], ["claude-searchbot"], ["perplexity-user"], ["perplexitybot"], ["mistralai-user"], ["duckassistbot"],
			["meta-externalfetcher"], ["youbot"], ["google-notebooklm"],
		],
	],
	[
		"ai-training",
		[
			["gptbot"], ["claudebot"], ["claude-web"], ["anthropic-ai"], ["ccbot"], ["bytespider"], ["amazonbot"], ["meta-externalagent"], ["facebookbot"], ["cohere-ai"],
			["cohere-training-data-crawler"], ["diffbot"], ["imagesiftbot"], ["omgili"], ["ai2bot"], ["timpibot"], ["pangubot"], ["google-cloudvertexbot"], ["img2dataset"],
		],
	],
	[
		"seo",
		[
			["ahrefsbot"], ["ahrefssiteaudit"], ["semrushbot"], ["siteauditbot"], ["mj12bot"], ["dotbot"], ["rogerbot"], ["blexbot"], ["dataforseobot"], ["serpstatbot"],
			["seokicks"], ["barkrowler"], ["megaindex"], ["screaming frog"], ["linkdexbot"],
		],
	],
	[
		"search",
		[
			["googlebot"], ["google-inspectiontool"], ["storebot-google"], ["googleother"], ["bingbot"], ["bingpreview"], ["applebot"], ["yandex"], ["baiduspider"],
			["duckduckbot"], ["petalbot"], ["seznambot"], ["yeti/"], ["sogou"], ["qwantbot"], ["slurp", "yahoo slurp"], ["naver"],
		],
	],
	[
		"tools",
		[
			["curl/", "curl"], ["wget/", "wget"], ["python-requests"], ["python-urllib"], ["python-httpx"], ["aiohttp"], ["scrapy"], ["go-http-client"], ["okhttp"],
			["java/", "java"], ["apache-httpclient"], ["libwww-perl"], ["lwp::"], ["guzzlehttp"], ["axios/", "axios"], ["node-fetch"], ["undici"], ["httpie"],
			["postmanruntime", "postman"], ["insomnia/", "insomnia"], ["headlesschrome"], ["phantomjs"],
		],
	],
];

/** Where the engines that say so publish that their crawlers live, by reverse DNS. */
const ENGINE_DOMAINS: Record<string, readonly string[]> = {
	googlebot: [".googlebot.com", ".google.com"],
	"google-inspectiontool": [".googlebot.com", ".google.com"],
	"storebot-google": [".googlebot.com", ".google.com"],
	googleother: [".googlebot.com", ".google.com"],
	bingbot: [".search.msn.com"],
	bingpreview: [".search.msn.com"],
	applebot: [".applebot.apple.com"],
	yandex: [".yandex.ru", ".yandex.net", ".yandex.com"],
	baiduspider: [".baidu.com", ".baidu.jp"],
	petalbot: [".petalsearch.com", ".aspiegel.com"],
	seznambot: [".seznam.cz"],
};

export interface KnownBot {
	kind: Exclude<BotKind, "fake">;
	name: string;
}

/** The bot a user agent says it is, or null. */
export function knownBot(userAgent: string | undefined): KnownBot | null {
	if (!userAgent) return null;
	const text = userAgent.slice(0, 1000).toLowerCase();
	for (const [kind, names] of BOTS)
		for (const [match, name] of names) if (text.includes(match)) return { kind, name: name ?? match.replace(/\/$/, "") };
	return null;
}

const COUNTRY_HEADERS: Record<CountrySource, string> = {
	cloudflare: "cf-ipcountry",
	vercel: "x-vercel-ip-country",
	cloudfront: "cloudfront-viewer-country",
	fastly: "fastly-geo-country-code",
};

/** What must stay reachable: robots.txt is how a bot learns to stay away, the other renews certificates. */
const ALWAYS_OPEN = compileIgnore(["/robots.txt", "/.well-known/acme-challenge/**"]);

const DENIED: DecoyAnswer = {
	status: 403,
	headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
	body: "Forbidden\n",
};

export interface AccessDenied {
	event: DecoyEvent | null;
	/** Set in "block" mode. */
	deny: DecoyAnswer | null;
	/** Sign this and pass the hash to `withClient`. "" when the address is unknown. */
	clientText: string;
}

const MINUTE = 60_000;

export class AccessRules {
	readonly mode: DefenceMode;
	private readonly kinds: ReadonlySet<BotKind>;
	private readonly agents: readonly string[];
	private readonly blocked: ReadonlySet<string>;
	private readonly only: ReadonlySet<string> | null;
	private readonly countryFrom: AccessRuleOptions["countryFrom"];
	private readonly applies: (path: string) => boolean;
	private readonly ignored: (path: string) => boolean;
	private readonly allowed: (ip: string) => boolean;
	private readonly perClient = new BurstLimiter(1, MINUTE);
	private readonly records = new BurstLimiter(30, 2000);
	private warned = false;

	constructor(
		options: AccessRuleOptions = {},
		env?: string,
		private readonly isEngine: SearchEngineCheck = () => null,
	) {
		const warn = (text: string) => console.warn(`[autter-runtime] access rules: ${text}`);
		this.mode = defenceMode(options.respond, env);
		const known = new Set<string>([...BOTS.map(([kind]) => kind), "fake"]);
		for (const kind of options.bots ?? []) if (!known.has(kind)) warn(`"${kind}" is not a kind of bot`);
		this.kinds = new Set(options.bots?.filter((kind) => known.has(kind)));
		this.agents = (options.userAgents ?? []).map((text) => text.trim().toLowerCase()).filter((text) => {
			if (text.length < 3) warn(`"${text}" in userAgents is too short; it matches nothing`);
			return text.length >= 3;
		});
		const countries = (list: readonly string[] | undefined) =>
			(list ?? []).map((code) => code.trim().toUpperCase()).filter((code) => {
				const valid = code === "T1" || /^[A-Z]{2}$/.test(code);
				if (!valid) warn(`"${code}" is not a two-letter country code`);
				return valid;
			});
		this.blocked = new Set(countries(options.blockCountries));
		const only = countries(options.onlyCountries);
		// A list with nothing valid on it must not shut out the world.
		this.only = only.length ? new Set(only) : null;
		this.countryFrom = options.countryFrom;
		const lower = (globs: readonly string[] | undefined) => compileIgnore(globs?.map((glob) => glob.toLowerCase()));
		this.applies = options.paths?.length ? lower(options.paths) : () => true;
		this.ignored = lower(options.ignore);
		this.allowed = compileAddresses(options.allow, (entry) => warn(`"${entry}" in allow is not an address or CIDR range`));
		if ((this.blocked.size || this.only) && !this.countryFrom) warn("country rules need countryFrom, the host that knows the visitor's country; no country is turned away");
	}

	/** Null for a request no rule turns away. */
	check(request: DecoyRequest, now = Date.now()): AccessDenied | null {
		if (this.mode === "off") return null;
		const path = (cleanPath(request.url) ?? request.url.split(/[?#]/)[0] ?? "/").toLowerCase();
		if (ALWAYS_OPEN(path) || !this.applies(path) || this.ignored(path)) return null;
		const address = request.address ? normalizeClientIp(request.address) : null;
		if (address && this.allowed(address)) return null;
		const rule = this.botRule(request, address) ?? this.countryRule(request);
		if (!rule) return null;
		const block = this.mode === "block";
		const repeated = this.perClient.take(`${rule.kind}|${rule.value}|${address ?? ""}`, "denied", now);
		const record = repeated >= 0 && this.records.take("records", "denied", now) >= 0;
		return {
			clientText: address ? decoyClientText(address) : "",
			deny: block ? DENIED : null,
			event: record
				? {
						message: `${block ? "Turned away" : "Would have turned away"} ${rule.text}`,
						attributes: {
							"autter.event.type": "access_rule",
							"autter.access.action": block ? "blocked" : "would_block",
							"autter.access.rule": rule.kind,
							"autter.access.value": rule.value,
							...(repeated ? { "autter.access.repeated": repeated } : {}),
						},
					}
				: null,
		};
	}

	private botRule(request: DecoyRequest, address: string | null): { kind: string; value: string; text: string } | null {
		if (!this.kinds.size && !this.agents.length) return null;
		const userAgent = request.header("user-agent");
		const bot = knownBot(userAgent);
		if (bot && this.kinds.has(bot.kind)) return { kind: bot.kind, value: bot.name, text: `the bot ${bot.name}` };
		if (bot && this.kinds.has("fake") && address) {
			const domains = ENGINE_DOMAINS[bot.name];
			// Behind a proxy whose address stands for everybody, nobody can be checked.
			if (domains && !whyUnblockable(request, address, this.allowed) && this.isEngine(domains, address) === false)
				return { kind: "fake", value: bot.name, text: `a client that says it is ${bot.name} and is not` };
		}
		if (!userAgent || !this.agents.length) return null;
		const text = userAgent.slice(0, 1000).toLowerCase();
		const own = this.agents.find((agent) => text.includes(agent));
		return own ? { kind: "custom", value: own, text: `a client by its user agent (${own})` } : null;
	}

	private countryRule(request: DecoyRequest): { kind: string; value: string; text: string } | null {
		if (!this.countryFrom || (!this.blocked.size && !this.only)) return null;
		const raw = typeof this.countryFrom === "function" ? this.countryFrom((name) => request.header(name)) : request.header(COUNTRY_HEADERS[this.countryFrom]);
		const country = raw?.trim().toUpperCase() ?? "";
		if ((country !== "T1" && !/^[A-Z]{2}$/.test(country)) || country === "XX") {
			if (!raw && !this.warned) {
				this.warned = true;
				console.warn("[autter-runtime] access rules: a request came without a country, so it got through. Check countryFrom, and that your app can only be reached through that host");
			}
			return null;
		}
		if (!this.blocked.has(country) && (!this.only || this.only.has(country))) return null;
		return { kind: "country", value: country, text: country === "T1" ? "a visitor from the Tor network" : `a visitor from ${country}` };
	}
}
