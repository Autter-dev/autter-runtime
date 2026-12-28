/**
 * Decoys: files, pages and keys an attacker looks for and a normal user has
 * no reason to touch (`/.env`, `/.git/config`, `/wp-login.php`, …). The SDKs
 * answer them only where the app itself would answer 404, so a decoy never
 * hides a real route.
 *
 * Some answers carry a planted credential. It opens nothing: it is a random
 * id signed with a secret of the project, so any replica recognises it when
 * somebody sends it back, with no shared state. Using one is deliberate.
 *
 * This module has no crypto of its own (runtime-core runs on edge runtimes):
 * the caller passes in the signature. What it reports never includes the
 * requested URL, the credential or the client's address, only the catalog's
 * own path, the credential's id and a keyed hash.
 */

export type DecoyKind =
	| "env-file"
	| "source-control"
	| "backup"
	| "cloud-credentials"
	| "admin-panel"
	| "debug"
	| "remote-exec"
	| "custom";

type Shape = "env" | "source-map" | "listing" | "log" | "git-config" | "git-head" | "sql" | "json" | "php" | "actuator" | "login" | "forbidden";

interface CatalogEntry {
	kind: DecoyKind;
	/** What is reported: the catalog's spelling, never the requested URL. */
	path: string;
	test: RegExp;
	shape: Shape;
	/** Only for a client that already touched a decoy: ordinary visitors ask for these too. */
	deeper?: true;
}

/** At most four folders in front, so `/api/.env` matches and a long path costs nothing. */
const UNDER = "^(?:/[\\w.-]{1,40}){0,4}/";
const at = (kind: DecoyKind, path: string, shape: Shape, source: string, anywhere = false): CatalogEntry => ({
	kind,
	path,
	shape,
	test: new RegExp(`${anywhere ? UNDER : "^/"}${source}/?$`, "i"),
});

/**
 * Left out on purpose, because people and tools ask for them for good
 * reasons: `/admin`, `/config.json`, `/swagger.json`, `/openapi.json`,
 * `/graphql`, `/actuator/health`, `/metrics`, `/.well-known/*`, `/robots.txt`.
 */
const CATALOG: readonly CatalogEntry[] = [
	at("env-file", "/.env", "env", "\\.env", true),
	at("env-file", "/.env.production", "env", "\\.env\\.(?:prod|production|live)", true),
	at("env-file", "/.env.local", "env", "\\.env\\.(?:local|dev|development|staging|stage)", true),
	at("env-file", "/.env.backup", "env", "\\.env\\.?(?:bak|backup|old|save|swp|~)", true),
	at("source-control", "/.git/config", "git-config", "\\.git/config", true),
	at("source-control", "/.git/HEAD", "git-head", "\\.git/HEAD", true),
	at("source-control", "/.git/index", "forbidden", "\\.git/(?:index|logs/HEAD|packed-refs)", true),
	at("source-control", "/.svn/entries", "forbidden", "\\.svn/(?:entries|wc\\.db)", true),
	at("backup", "/backups", "listing", "backups?"),
	at("backup", "/backup.sql", "sql", "(?:backups?/)?(?:backup|dump|database|db|mysql|users)\\.sql"),
	at("backup", "/backup.zip", "forbidden", "(?:backups?/)?(?:backup|www|site|html|public_html)\\.(?:zip|tar|tar\\.gz|tgz|rar|7z)"),
	at("backup", "/wp-config.php.bak", "php", "(?:wp-config|config|configuration|settings)\\.php(?:\\.(?:bak|old|save|swp|txt)|~)", true),
	at("backup", "/credentials.json", "json", "(?:credentials|secrets?|passwords?)\\.json"),
	at("cloud-credentials", "/.aws/credentials", "forbidden", "\\.aws/(?:credentials|config)", true),
	at("cloud-credentials", "/.kube/config", "forbidden", "\\.kube/config", true),
	at("cloud-credentials", "/.docker/config.json", "forbidden", "\\.docker/config\\.json", true),
	at("cloud-credentials", "/.ssh/id_rsa", "forbidden", "\\.ssh/(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys)", true),
	at("admin-panel", "/wp-login.php", "login", "(?:wp/|wordpress/|blog/)?wp-login\\.php"),
	at("admin-panel", "/wp-admin", "login", "(?:wp/|wordpress/|blog/)?wp-admin(?:/(?:index|admin|install|setup-config)\\.php)?"),
	at("admin-panel", "/phpmyadmin", "login", "(?:phpmyadmin|pma|myadmin|mysqladmin)(?:/index\\.php)?"),
	at("admin-panel", "/adminer.php", "login", "adminer(?:-[\\d.]{1,10})?\\.php"),
	at("admin-panel", "/manager/html", "login", "(?:manager|host-manager)/html"),
	at("debug", "/actuator/env", "actuator", "actuator/(?:env|configprops)"),
	at("debug", "/actuator/heapdump", "forbidden", "actuator/(?:heapdump|threaddump|gateway/routes|jolokia)"),
	at("debug", "/phpinfo.php", "forbidden", "(?:phpinfo|info|php_info)\\.php"),
	at("debug", "/server-status", "forbidden", "server-(?:status|info)"),
	at("debug", "/_profiler", "forbidden", "(?:_profiler|_ignition/execute-solution|telescope/requests)"),
	at("remote-exec", "/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php", "forbidden", "vendor/phpunit/(?:phpunit/)?(?:src/)?Util/PHP/eval-stdin\\.php", true),
	at("remote-exec", "/shell.php", "forbidden", "(?:shell|cmd|c99|r57|webshell|wso)\\.php"),
	at("remote-exec", "/cgi-bin", "forbidden", "cgi-bin(?:/[\\w.%-]{1,60}){0,4}"),
	at("remote-exec", "/xmlrpc.php", "forbidden", "(?:wp/|wordpress/|blog/)?xmlrpc\\.php"),
	{ ...at("source-control", "/app.js.map", "source-map", "(?:[\\w.@~-]{1,80}/){0,6}[\\w.@~-]{1,120}\\.m?js\\.map"), deeper: true },
	{ ...at("debug", "/logs/app.log", "log", "(?:var/)?(?:logs?/)?(?:app|application|access|error|debug|production)\\.log"), deeper: true },
	{ ...at("backup", "/config.json", "json", "(?:config/|settings/)?(?:config|settings|database|production|app)\\.(?:json|ya?ml|ini)"), deeper: true },
	{ ...at("debug", "/api/internal", "json", "api/(?:v\\d/)?(?:internal|private|debug|admin)(?:/[\\w-]{1,40}){0,3}"), deeper: true },
];

/** The decoy paths, as they are reported. */
export const DECOY_PATHS: readonly string[] = Object.freeze(CATALOG.map((entry) => entry.path));

export interface DecoyMatch {
	kind: DecoyKind;
	path: string;
	/** Whether the answer has room for a planted credential. */
	plants: boolean;
	/** Answer it only to a client that already touched a decoy. */
	deeper: boolean;
	/** @internal */
	shape: Shape;
}

const MAX_PATH = 300;

/** The path as a router reads it: no query, percent-decoded, no doubled slashes. */
export function cleanPath(raw: string): string | null {
	const path = raw.split(/[?#]/)[0] ?? "";
	if (!path.startsWith("/") || path.length > MAX_PATH) return null;
	let decoded = path;
	if (path.includes("%")) {
		try {
			decoded = decodeURIComponent(path);
		} catch {
			return null;
		}
	}
	return decoded.replace(/\/{2,}/g, "/");
}

/**
 * The decoy a request path asks for, or null. `extra` paths are the app's
 * own (exact, answered 403); `ignored` paths are never decoys.
 */
export function compileDecoys(
	extra: readonly string[] = [],
	ignored: (path: string) => boolean = () => false,
): (path: string) => DecoyMatch | null {
	const own = new Set(extra.filter((path) => path.startsWith("/")).slice(0, 200));
	return (raw) => {
		const path = cleanPath(raw);
		if (!path || path === "/" || ignored(path)) return null;
		if (own.has(path)) return { kind: "custom", path, plants: false, deeper: false, shape: "forbidden" };
		const entry = CATALOG.find((candidate) => candidate.test.test(path));
		if (!entry) return null;
		return {
			kind: entry.kind,
			path: entry.path,
			shape: entry.shape,
			deeper: entry.deeper === true,
			plants: !["forbidden", "login", "git-head", "listing"].includes(entry.shape),
		};
	};
}

// ---------------------------------------------------------------------------
// Planted credentials
// ---------------------------------------------------------------------------

const ID_LENGTH = 12;
const MAC_LENGTH = 20;
const PREFIXES = ["svc", "int", "ops", "app"] as const;
const TOKEN_NAMES = ["INTERNAL_API_TOKEN", "SERVICE_TOKEN", "ADMIN_API_KEY", "OPS_API_TOKEN"] as const;
const USERS = ["deploy", "ops", "service", "backoffice"] as const;
/** Bounded and linear: no part can match in two ways. */
const TOKEN_RE = /(?:svc|int|ops|app)_([0-9a-f]{12})([0-9a-f]{20})(?![0-9a-f])/g;

/** Text to sign (HMAC-SHA256, hex) for the credential with this id. */
export const plantedText = (id: string): string => `autter-decoy|credential|${id}`;
/**
 * Text to sign for the id of the credential this client finds at this decoy.
 * The same client finds the same file every time, on every replica: a key
 * that changes on each request gives the decoy away.
 */
export const decoyPlaceText = (address: string, path: string): string => `autter-decoy|place|${address}|${path}`;
/** Text to sign for the client's keyed hash. */
export const decoyClientText = (address: string): string => `autter-decoy|client|${address}`;
/** Text to sign once per project: varies names, so decoys differ between projects. */
export const DECOY_VARIANT_TEXT = "autter-decoy|variant";

export interface PlantedCredential {
	id: string;
	token: string;
	user: string;
	name: string;
	/** The folder of a page that doesn't exist, told only in a sentence: see `followedPath`. */
	folder: string;
}

/** `signature` is the hex signature of `plantedText(id)`, `variant` that of DECOY_VARIANT_TEXT. */
export function plantCredential(id: string, signature: string, variant: string): PlantedCredential {
	const pick = (offset: number) => Number.parseInt(variant.slice(offset, offset + 2), 16) || 0;
	return {
		id,
		token: `${PREFIXES[pick(0) % PREFIXES.length]}_${id}${signature.slice(0, MAC_LENGTH)}`,
		name: TOKEN_NAMES[pick(2) % TOKEN_NAMES.length]!,
		user: USERS[pick(4) % USERS.length]!,
		folder: `ops-${id}${signature.slice(FOLDER_MAC_AT, FOLDER_MAC_AT + FOLDER_MAC_LENGTH)}`,
	};
}

/** Another part of the credential's signature than the token's, so neither gives away the other. */
const FOLDER_MAC_AT = 40;
const FOLDER_MAC_LENGTH = 8;
const FOLDER_RE = /(?:^|\/)internal\/ops-([0-9a-f]{12})([0-9a-f]{8})(?:\/|$)/;

/**
 * A decoy file says in words where the "ops console" is and never writes the
 * path out. A scanner has no such path on its list and none to copy, so
 * whoever asks for it read the file and understood it: an AI agent, or a
 * person. Null for every other path. Still to be checked with `isFollowed`.
 */
export function followedPath(path: string): { id: string; mac: string } | null {
	const found = FOLDER_RE.exec(path);
	return found ? { id: found[1]!, mac: found[2]! } : null;
}

/** Whether this project's own decoy told of that folder. `signature` is that of `plantedText(id)`. */
export const isFollowed = (followed: { mac: string }, signature: string): boolean =>
	signature.length >= FOLDER_MAC_AT + FOLDER_MAC_LENGTH &&
	followed.mac === signature.slice(FOLDER_MAC_AT, FOLDER_MAC_AT + FOLDER_MAC_LENGTH);

/** Describes, never instructs: decoy text must not tell a reader, or its tool, what to do. */
const note = (c: PlantedCredential): string => `The ops console is under internal, in the folder ${c.folder}.`;

/** A fresh credential id from random hex (at least 12 characters). */
export function plantedId(randomHex: string): string {
	return randomHex.replace(/[^0-9a-f]/g, "").slice(0, ID_LENGTH).padEnd(ID_LENGTH, "0");
}

export interface CredentialCandidate {
	id: string;
	mac: string;
	/** Where it was sent. Another page can put one in a URL; only the sender's own code sets a header. */
	via: "header" | "basic" | "cookie" | "url";
}

const CREDENTIAL_HEADERS = ["authorization", "x-api-key", "api-key", "x-auth-token", "x-access-token", "cookie"];

function basicText(value: string): string {
	const encoded = /^basic\s+([A-Za-z0-9+/=]{4,1024})$/i.exec(value.trim())?.[1];
	if (!encoded) return "";
	try {
		return atob(encoded);
	} catch {
		return "";
	}
}

/**
 * Strings in the request's credential headers and URL shaped like a planted
 * credential (five at most). Each still has to match its signature: see
 * `isPlanted`. The body is never read.
 */
export function credentialCandidates(
	header: (name: string) => string | undefined,
	url: string,
): CredentialCandidate[] {
	const texts: Array<[CredentialCandidate["via"], string]> = [];
	for (const name of CREDENTIAL_HEADERS) {
		const value = header(name)?.slice(0, 8192);
		if (!value) continue;
		texts.push([name === "cookie" ? "cookie" : "header", value]);
		if (name === "authorization") texts.push(["basic", basicText(value)]);
	}
	texts.push(["url", url.slice(0, 4096)]);
	const found = new Map<string, CredentialCandidate>();
	for (const [via, text] of texts) {
		for (const match of text.matchAll(TOKEN_RE)) {
			if (found.size >= 5) return [...found.values()];
			if (!found.has(match[0])) found.set(match[0], { id: match[1]!, mac: match[2]!, via });
		}
	}
	return [...found.values()];
}

/** Whether a candidate is one this project planted. `signature` is that of `plantedText(candidate.id)`. */
export const isPlanted = (candidate: CredentialCandidate, signature: string): boolean =>
	candidate.mac === signature.slice(0, MAC_LENGTH);

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

export interface DecoyAnswer {
	status: number;
	headers: Record<string, string>;
	body: string;
}

function bodyOf(shape: Shape, c: PlantedCredential): { type: string; text: string } {
	switch (shape) {
		case "env":
			return {
				type: "text/plain; charset=utf-8",
				text: `# ${note(c)}\nAPP_ENV=production\nAPP_PORT=8080\nLOG_LEVEL=info\nSESSION_TTL=86400\nBACKUP_PATH=/backups\nADMIN_USER=${c.user}\nADMIN_PASSWORD=${c.token}\n${c.name}=${c.token}\n`,
			};
		case "git-config":
			return {
				type: "text/plain; charset=utf-8",
				text: `# ${note(c)}\n[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[remote "origin"]\n\turl = https://${c.user}:${c.token}@git.internal/app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n`,
			};
		case "sql":
			return {
				type: "application/sql",
				text: `-- ${note(c)}\nCREATE TABLE api_tokens (\n  id integer PRIMARY KEY,\n  name text NOT NULL,\n  token text NOT NULL\n);\nINSERT INTO api_tokens VALUES (1, '${c.user}', '${c.token}');\n`,
			};
		case "php":
			return {
				type: "text/plain; charset=utf-8",
				text: `<?php\n// ${note(c)}\ndefine('APP_ENV', 'production');\ndefine('ADMIN_USER', '${c.user}');\ndefine('${c.name}', '${c.token}');\n`,
			};
		case "json":
			return {
				type: "application/json; charset=utf-8",
				text: `${JSON.stringify({ environment: "production", user: c.user, [c.name.toLowerCase()]: c.token, note: note(c) }, null, 2)}\n`,
			};
		case "actuator":
			return {
				type: "application/json; charset=utf-8",
				text: JSON.stringify({
					activeProfiles: ["production"],
					propertySources: [
						{ name: "systemEnvironment", properties: { ADMIN_USER: { value: c.user }, [c.name]: { value: c.token } } },
					],
				}),
			};
		case "source-map":
			return {
				type: "application/json; charset=utf-8",
				text: JSON.stringify({
					version: 3,
					sources: ["src/config/internal.ts"],
					sourcesContent: [`export const internalApi = "/api/internal";\nexport const ${c.name} = "${c.token}";\n`],
					names: [],
					mappings: "AAAA",
				}),
			};
		case "log":
			return {
				type: "text/plain; charset=utf-8",
				text: `INFO  server listening on 8080\nWARN  retrying /api/internal/sync as ${c.user} with ${c.name}=${c.token}\nINFO  backup written to /backups\nINFO  ${note(c)}\n`,
			};
		default:
			return { type: "text/plain; charset=utf-8", text: "" };
	}
}

/**
 * The answer to a decoy request. Admin pages ask for a password with HTTP
 * Basic instead of showing a login form: no page of the app imitates a sign-in
 * screen, and nothing typed is read beyond the planted-credential check.
 */
export function decoyAnswer(match: DecoyMatch, credential: PlantedCredential | null): DecoyAnswer {
	const headers: Record<string, string> = { "cache-control": "no-store", "x-robots-tag": "noindex" };
	const plain = (status: number, body: string): DecoyAnswer => ({
		status,
		headers: { ...headers, "content-type": "text/plain; charset=utf-8" },
		body,
	});
	if (match.shape === "login")
		return {
			...plain(401, "Unauthorized\n"),
			headers: { ...headers, "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Basic realm="Restricted"' },
		};
	if (match.shape === "listing") return plain(200, "backup.sql\nbackup.zip\ncredentials.json\n");
	if (match.shape === "git-head") return plain(200, "ref: refs/heads/main\n");
	if (match.shape === "forbidden" || !credential) return plain(403, "Forbidden\n");
	const { type, text } = bodyOf(match.shape, credential);
	return { status: 200, headers: { ...headers, "content-type": type }, body: text };
}
