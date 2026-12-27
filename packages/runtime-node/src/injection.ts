import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { IncomingMessage } from "node:http";
import { Hook } from "require-in-the-middle";
import {
	BurstLimiter,
	SqlText,
	compileIgnore,
	decoyClientText,
	defenceMode,
	escapesFolder,
	injectsShell,
	normalizeClientIp,
	type DefenceMode,
	type SqlDialect,
} from "@autter/runtime-core";
import { markCaptured } from "./captured.js";
import { clientHash, type KoaDecoyContext } from "./decoys.js";
import { emitDecoyEvent, local } from "./logger.js";
import { nodeInput, type RequestInput } from "./request-input.js";
import { sharedSlot } from "./shared.js";

/**
 * Stops a request whose input changes what a database query, a shell command
 * or a file path means (the checks: runtime-core injection.ts). It looks at
 * the finished query just before the driver sends it, next to what the
 * visitor sent, so it needs no list of attacks and sees through the app's
 * own code. Off until the app calls `autterInjection()`.
 *
 * A check that fails lets the call through: this must never break an app.
 */
export type InjectionKind = "sql" | "shell" | "files";

export interface AutterInjectionOptions {
	/**
	 * "watch" (default) records what would have been blocked, "block" makes the
	 * query, command or file call fail with an `AutterInjectionError`, "off"
	 * does nothing. `AUTTER_INJECTION=off` (or `watch`) overrides this without
	 * a code change.
	 */
	respond?: DefenceMode;
	/** What to look at. Default: all three. */
	protect?: readonly InjectionKind[];
	/** Path globs of requests to leave alone, e.g. an admin page that runs SQL a person typed. */
	ignore?: readonly string[];
	/**
	 * Database drivers that cannot be found by themselves: a postgres.js
	 * client, `DatabaseSync` from `node:sqlite`, or a driver your bundler
	 * copied into your own code (`[pg]`).
	 */
	drivers?: readonly unknown[];
}

/** What a blocked query, command or file call fails with. Says nothing about the input. */
export class AutterInjectionError extends Error {
	override readonly name = "AutterInjectionError";
	readonly code = "AUTTER_INJECTION_BLOCKED";
	readonly status = 403;
	readonly statusCode = 403;
	constructor(readonly kind: InjectionKind) {
		super(`Autter Runtime blocked ${WHAT[kind]}`);
	}
}

const WHAT: Record<InjectionKind, string> = { sql: "an SQL injection", shell: "a shell injection", files: "a path traversal" };

type Inspect = (kind: InjectionKind, text: string, how: { driver: string; dialect?: SqlDialect }) => AutterInjectionError | null;

interface InjectionSlot {
	inspect: Inspect | null;
	/** What the visitor sent, for servers without a request summary (Koa). */
	inputs: AsyncLocalStorage<RequestInput>;
	installed: Set<InjectionKind>;
	/** The wrapped function being checked: the app's own frames are the ones below it. */
	hook?: Fn;
}
/** One set of hooks a process: the drivers are shared by every copy of this package. */
const slot = sharedSlot<InjectionSlot>("injection", () => ({ inspect: null, inputs: new AsyncLocalStorage(), installed: new Set() }));

const MINUTE = 60_000;
const MAX_KNOWN = 500;
const MAX_KNOWN_LENGTH = 4000;
/** Characters compared for one query at most, so a request full of long lists cannot hold the process. */
const MAX_WORK = 100_000_000;

/** The line of the app's own code that made the call: `src/users.ts:42`. */
function calledFrom(): string | null {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 60;
	const trace: { stack?: string } = {};
	Error.captureStackTrace(trace, slot.hook);
	const stack = trace.stack ?? "";
	Error.stackTraceLimit = limit;
	for (const line of stack.split("\n").slice(1)) {
		// Next.js's build output: its chunk names say nothing, the route does.
		if (/[\\/]\.next[\\/]/.test(line)) return null;
		if (/node:|[\\/]node_modules[\\/]|[\\/]runtime-(?:node|next)[\\/]dist[\\/]|<anonymous>|\bnative\b/.test(line)) continue;
		const found = /\(?((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^()]*?):(\d+):\d+\)?$/.exec(line.trim().replace(/^at (?:async )?/, "").replace(/^[^(]*\((?=.*\)$)/, "("));
		if (!found) continue;
		const file = found[1]!.startsWith("file:") ? fileURLToPath(found[1]!) : found[1]!;
		const inside = relative(process.cwd(), file);
		const shown = inside.startsWith("..") || isAbsolute(inside) ? file.split(/[\\/]/).slice(-2).join("/") : inside;
		return `${shown.replace(/\\/g, "/")}:${found[2]}`.slice(0, 200);
	}
	return null;
}

function inspector(options: AutterInjectionOptions, mode: DefenceMode): Inspect {
	const ignored = compileIgnore(options.ignore as string[] | undefined);
	const kinds = new Set<InjectionKind>(options.protect ?? ["sql", "shell", "files"]);
	const perPlace = new BurstLimiter(1, MINUTE);
	const records = new BurstLimiter(30, 2000);
	/** Queries that ran without holding any input: the app's own words, whatever a visitor types. */
	const known = new Set<string>();

	const find = (kind: InjectionKind, text: string, dialect: SqlDialect, input: RequestInput): string | null => {
		const candidates = input.candidates();
		if (kind === "shell") return candidates.find((one) => one.shell && injectsShell(text, one.shell))?.from ?? null;
		if (kind === "files") return candidates.find((one) => one.path && escapesFolder(text, one.path))?.from ?? null;
		if (known.has(text)) return null;
		const sql = new SqlText(text, dialect);
		let work = MAX_WORK;
		let own = true;
		for (const one of candidates) {
			if (!one.sql) continue;
			if ((work -= text.length) < 0) return null;
			if (!sql.includes(one.sql)) continue;
			own = false;
			if (sql.injectedBy(one.sql)) return one.from;
		}
		if (own && text.length <= MAX_KNOWN_LENGTH) {
			known.add(text);
			if (known.size > MAX_KNOWN) known.delete(known.values().next().value as string);
		}
		return null;
	};

	return (kind, text, { driver, dialect = "postgres" }) => {
		try {
			const input = slot.inputs.getStore() ?? local.getStore()?.input;
			if (!input || !text || !kinds.has(kind)) return null;
			const from = find(kind, text, dialect, input);
			if (!from) return null;
			const request = input.request();
			if (ignored((request.url.split(/[?#]/)[0] ?? "/") || "/")) return null;
			const block = mode === "block";
			const seen = `${kind}|${text}`;
			if (!input.reported.has(seen)) {
				input.reported.add(seen);
				const at = calledFrom();
				const address = request.address ? normalizeClientIp(request.address) : null;
				const client = address ? clientHash(decoyClientText(address)).slice(0, 32) : "";
				const repeated = perPlace.take(`${kind}|${from}|${at ?? local.getStore()?.name}|${client}`, "injection", Date.now());
				if (repeated >= 0 && records.take("records", "injection", Date.now()) >= 0)
					emitDecoyEvent(`${block ? "Blocked" : "Would have blocked"} ${WHAT[kind]} through ${from}`, {
						"autter.event.type": "injection",
						"autter.injection.action": block ? "blocked" : "would_block",
						"autter.injection.kind": kind,
						"autter.injection.driver": driver,
						"autter.injection.input": from,
						...(at ? { "autter.injection.at": at } : {}),
						...(client ? { "autter.injection.client": client } : {}),
						...(repeated ? { "autter.injection.repeated": repeated } : {}),
					});
			}
			if (!block) return null;
			const error = new AutterInjectionError(kind);
			markCaptured(error); // it has its own record
			return error;
		} catch {
			return null;
		}
	};
}

// ---------------------------------------------------------------------------
// Hooks. Each calls the original untouched unless `inspect` returns an error,
// and then fails the way that function fails by itself.
// ---------------------------------------------------------------------------

type Fn = (this: unknown, ...args: unknown[]) => unknown;
type Fail = (error: Error, args: unknown[], self: unknown) => unknown;
type Check = (args: unknown[]) => AutterInjectionError | null;

const WRAPPED = Symbol.for("autter.runtime.injection.wrapped");

function wrap(target: unknown, name: string, check: Check, fail: Fail): void {
	try {
		// The object that holds the function: a class can inherit it.
		let owner = target as Record<string, unknown> | null;
		while (owner && !Object.prototype.hasOwnProperty.call(owner, name)) owner = Object.getPrototypeOf(owner) as typeof owner;
		const original = owner?.[name] as (Fn & Record<PropertyKey, unknown>) | undefined;
		if (!owner || typeof original !== "function" || original[WRAPPED]) return;
		const wrapped = function (this: unknown, ...args: unknown[]) {
			slot.hook = wrapped;
			const error = check(args);
			return error ? fail(error, args, this) : original.apply(this, args);
		};
		for (const key of Reflect.ownKeys(original)) {
			const property = Object.getOwnPropertyDescriptor(original, key)!;
			if (key !== "prototype" && key !== promisify.custom && Object.getOwnPropertyDescriptor(wrapped, key)?.configurable !== false) Object.defineProperty(wrapped, key, property);
		}
		const promised = original[promisify.custom] as Fn | undefined;
		if (typeof promised === "function") {
			const wrappedPromise = function (this: unknown, ...args: unknown[]) {
				slot.hook = wrappedPromise;
				const error = check(args);
				return error ? Promise.reject(error) : promised.apply(this, args);
			};
			Object.defineProperty(wrapped, promisify.custom, { configurable: true, value: wrappedPromise });
		}
		Object.defineProperty(wrapped, WRAPPED, { value: true });
		owner[name] = wrapped;
	} catch {
		/* a frozen module: not covered */
	}
}

const thrown: Fail = (error) => {
	throw error;
};
const rejected: Fail = (error) => Promise.reject(error);
const calledBack: Fail = (error, args) => {
	const callback = args[args.length - 1];
	if (typeof callback !== "function") throw error;
	process.nextTick(callback as (error: Error) => void, error);
	return undefined;
};

/** pg: a promise without a callback. */
const pgFails: Fail = (error, args) => {
	const config = args[0] as { callback?: unknown; submit?: unknown } | undefined;
	if (typeof args[args.length - 1] === "function") return calledBack(error, args, null);
	if (typeof config?.callback === "function") return calledBack(error, [config.callback], null);
	if (typeof config?.submit === "function") throw error;
	return Promise.reject(error);
};

interface MysqlCommand extends EventEmitter {
	onResult?: (error: Error) => void;
	end?: (error: Error) => void;
}

/**
 * mysql and mysql2: every query is an emitter, and a pool waits for its "end"
 * to take the connection back. So it must end, and never by an "error" event
 * nobody listens to, which would end the process.
 */
const mysqlFails: Fail = (error, args) => {
	const [first] = args;
	const command: MysqlCommand = first instanceof EventEmitter ? first : new EventEmitter();
	const callback = args.find((arg) => typeof arg === "function") as ((error: Error) => void) | undefined;
	process.nextTick(() => {
		if (typeof command.end === "function") {
			if (!command.listenerCount("error")) command.on("error", () => {});
			command.end(error);
			return;
		}
		if (callback) callback(error);
		else if (typeof command.onResult === "function") command.onResult(error);
		else if (command.listenerCount("error")) command.emit("error", error);
		command.emit("end");
	});
	return command;
};

/** The SQL in a driver's first argument: a string, `{ text }` (pg) or `{ sql }` (mysql). */
function sqlOf(value: unknown): string {
	if (typeof value === "string") return value;
	const query = value as { text?: unknown; sql?: unknown } | null | undefined;
	return typeof query?.text === "string" ? query.text : typeof query?.sql === "string" ? query.sql : "";
}
const sqlCheck =
	(driver: string, dialect: SqlDialect): Check =>
	(args) =>
		slot.inspect?.("sql", sqlOf(args[0]), { driver, dialect }) ?? null;

type Loose = Record<string, unknown> & { prototype?: Record<string, unknown> };

function hookPg(holder: unknown): void {
	const prototype = (holder as Loose | undefined)?.prototype;
	if (typeof prototype?.query === "function") wrap(prototype, "query", sqlCheck("pg", "postgres"), pgFails);
}
function hookMysql(holder: unknown, driver: string): void {
	const prototype = (holder as Loose | undefined)?.prototype;
	for (const name of ["query", "execute"]) if (typeof prototype?.[name] === "function") wrap(prototype, name, sqlCheck(driver, "mysql"), mysqlFails);
}
function hookSqlite(holder: unknown, driver: string): void {
	const prototype = (holder as Loose | undefined)?.prototype;
	for (const name of ["prepare", "exec"]) if (typeof prototype?.[name] === "function") wrap(prototype, name, sqlCheck(driver, "sqlite"), thrown);
}
/** postgres.js has no class to hook: a client is a function, and so is the one a transaction gets. */
function hookPostgresJs(client: unknown): void {
	const sql = client as Record<string, unknown>;
	wrap(sql, "unsafe", sqlCheck("postgres", "postgres"), rejected);
	for (const name of ["begin", "savepoint"]) {
		const original = sql[name] as (Fn & { [WRAPPED]?: true }) | undefined;
		if (typeof original !== "function" || original[WRAPPED]) continue;
		const wrapped = function (this: unknown, ...args: unknown[]) {
			return original.apply(
				this,
				args.map((arg) =>
					typeof arg === "function"
						? (inner: unknown) => {
								hookPostgresJs(inner);
								return (arg as (sql: unknown) => unknown)(inner);
							}
						: arg,
				),
			);
		};
		Object.defineProperty(wrapped, WRAPPED, { value: true });
		sql[name] = wrapped;
	}
}

/** The files that define each driver's classes. */
const DRIVER_FILES: Array<[file: RegExp, hook: (exports: unknown) => void]> = [
	[/^pg\/lib\/(?:native\/)?client(?:\.js)?$/, hookPg],
	[/^pg-pool(?:\/index(?:\.js)?)?$/, hookPg],
	[/^mysql2\/lib\/(?:base\/)?(?:connection|pool)(?:\.js)?$/, (exports) => hookMysql(exports, "mysql2")],
	[/^mysql\/lib\/(?:Connection|Pool)(?:\.js)?$/, (exports) => hookMysql(exports, "mysql")],
	[/^better-sqlite3(?:\/lib\/(?:index|database)(?:\.js)?)?$/, (exports) => hookSqlite(exports, "better-sqlite3")],
];
function hookDriverFile(file: string, exports: unknown): void {
	for (const [pattern, hook] of DRIVER_FILES) if (pattern.test(file)) hook(exports);
}

function hookDrivers(): void {
	try {
		const { cache } = createRequire(join(process.cwd(), "autter-runtime-injection.cjs"));
		for (const [key, entry] of Object.entries(cache)) {
			const path = key.replace(/\\/g, "/");
			const at = path.lastIndexOf("/node_modules/");
			if (at >= 0) hookDriverFile(path.slice(at + 14), entry?.exports);
		}
	} catch {
		/* no CommonJS loader */
	}
	try {
		new Hook(["pg", "pg-pool", "mysql2", "mysql", "better-sqlite3"], { internals: true }, (exports, name) => {
			hookDriverFile(name.replace(/\\/g, "/"), exports);
			return exports;
		});
	} catch {
		/* no require hook: only what was loaded before is covered */
	}
}

function hookGivenDriver(driver: unknown): boolean {
	if (!driver || (typeof driver !== "object" && typeof driver !== "function")) return false;
	const given = driver as Loose & { default?: unknown };
	if (typeof given.unsafe === "function" && typeof given.begin === "function") hookPostgresJs(given);
	else if (typeof given.prototype?.prepare === "function") hookSqlite(given, given.name === "DatabaseSync" ? "node:sqlite" : "sqlite");
	else if ((given.Client as Loose | undefined)?.prototype?.query) (hookPg(given.Client), hookPg(given.Pool));
	else if (typeof given.createConnection === "function") (hookMysql(given.Connection, "mysql2"), hookMysql(given.Pool, "mysql2"));
	else return given.default !== undefined && given.default !== driver && hookGivenDriver(given.default);
	return true;
}

const builtin = createRequire(join(process.cwd(), "autter-runtime-injection.cjs"));

function hookShell(): void {
	const module = builtin("node:child_process") as Record<string, unknown>;
	const inspect = (command: string) => slot.inspect?.("shell", command, { driver: "child_process" }) ?? null;
	const whole: Check = (args) => (typeof args[0] === "string" ? inspect(args[0]) : null);
	/** Without `shell` the arguments go to the program as they are. */
	const withShell: Check = (args) => {
		const options = args.find((arg) => !!arg && typeof arg === "object" && !Array.isArray(arg)) as { shell?: unknown } | undefined;
		if (!options?.shell || typeof args[0] !== "string") return null;
		return inspect([args[0], ...(Array.isArray(args[1]) ? args[1].map(String) : [])].join(" "));
	};
	wrap(module, "exec", whole, thrown);
	wrap(module, "execSync", whole, thrown);
	for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) wrap(module, name, withShell, thrown);
}

function pathText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : "";
	return Buffer.isBuffer(value) ? value.toString() : "";
}

function hookFiles(): void {
	const module = builtin("node:fs") as Record<string, unknown> & { promises: Record<string, unknown> };
	const check =
		(paths: number): Check =>
		(args) => {
			const { inspect } = slot;
			if (!inspect || !(slot.inputs.getStore() ?? local.getStore()?.input)) return null;
			for (let i = 0; i < paths; i++) {
				const path = pathText(args[i]);
				const error = path ? inspect("files", resolve(path), { driver: "fs" }) : null;
				if (error) return error;
			}
			return null;
		};
	const one = ["readFile", "writeFile", "appendFile", "open", "readdir", "opendir", "unlink", "rm", "rmdir", "mkdir", "truncate"];
	const two = ["rename", "copyFile", "cp", "link", "symlink"];
	for (const name of [...one, ...two]) {
		const paths = two.includes(name) ? 2 : 1;
		wrap(module, name, check(paths), calledBack);
		wrap(module, `${name}Sync`, check(paths), thrown);
		wrap(module.promises, name, check(paths), rejected);
	}
	for (const name of ["createReadStream", "createWriteStream"]) wrap(module, name, check(1), thrown);
}

/**
 * Turn it on once, where the server starts, after `initAutterServer`:
 *
 *   autterInjection();                       // record what would be blocked
 *   autterInjection({ respond: "block" });   // stop it
 *
 * It needs to know what the visitor sent, from `autterRequests()` (Express),
 * `autterFastify`, `withRuntimeRequest` or `withAutter`. For Koa use
 * `autterKoaInjection`. Code that runs outside a request is left alone.
 *
 * Covered: pg, mysql, mysql2 and better-sqlite3, and what is built on them
 * (Knex, Drizzle, TypeORM, Sequelize), postgres.js through `drivers`,
 * `child_process`, and `fs`.
 */
export function autterInjection(options: AutterInjectionOptions = {}): void {
	const mode = defenceMode(options.respond, process.env.AUTTER_INJECTION);
	if (mode === "off") {
		slot.inspect = null;
		return;
	}
	slot.inspect = inspector(options, mode);
	const install = (kind: InjectionKind, hook: () => void) => {
		if (slot.installed.has(kind) || (options.protect && !options.protect.includes(kind))) return;
		slot.installed.add(kind);
		try {
			hook();
		} catch {
			/* not covered; the app runs as before */
		}
	};
	install("sql", hookDrivers);
	install("shell", hookShell);
	install("files", hookFiles);
	try {
		syncBuiltinESMExports(); // `import { exec } from "node:child_process"` sees the hooks too
	} catch {
		/* CommonJS callers are covered */
	}
	for (const driver of options.drivers ?? [])
		if (!hookGivenDriver(driver)) console.warn("[autter-runtime] injection: an entry in drivers is not a database driver this SDK knows; it is not covered");
}

/** Koa (2/3): `app.use(autterKoaInjection({ respond: "block" }))`, before your routes. */
export function autterKoaInjection(options: AutterInjectionOptions = {}) {
	autterInjection(options);
	return function autterKoaInjectionMiddleware(
		ctx: KoaDecoyContext & { request?: { body?: unknown }; params?: unknown },
		next: () => Promise<unknown>,
	): Promise<unknown> {
		const view = {
			get params() {
				return ctx.params;
			},
			get body() {
				return ctx.request?.body;
			},
			get ip() {
				return ctx.ip;
			},
		};
		return slot.inputs.run(nodeInput(ctx.req as IncomingMessage, view), next);
	};
}
