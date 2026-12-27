/**
 * Whether something a visitor sent changes what a SQL query, a shell command
 * or a file path means. Each check takes the finished text and one input, and
 * looks at where the input ended up in it: inside a string, a number or a
 * name it is only data; when it reaches past the one token it sits in, the
 * visitor wrote part of the code. Nothing here looks for "attack words", so
 * a search for `drop table` or a name like O'Brien is no match by itself.
 */

export type SqlDialect = "postgres" | "mysql" | "sqlite";

type TokenKind = "text" | "comment" | "other";
interface Token {
	start: number;
	end: number;
	kind: TokenKind;
	/** Lengths of the opening and closing marks around a text or comment; `close` 0 when it never ends. */
	open: number;
	close: number;
	/** Whether a backslash escapes the next character in it. */
	backslash?: boolean;
}

const WORD_START = /[\p{L}_@:$]/u;
const WORD = /[\p{L}\p{N}_$]/u;

/** One token starting at `at`, which is no white space. */
function tokenAt(sql: string, at: number, dialect: SqlDialect): Token {
	const char = sql[at]!;
	const next = sql[at + 1] ?? "";
	const until = (mark: string, from: number, kind: TokenKind, open: number): Token => {
		const found = sql.indexOf(mark, from);
		return found < 0
			? { start: at, end: sql.length, kind, open, close: 0 }
			: { start: at, end: found + mark.length, kind, open, close: mark.length };
	};
	const quoted = (mark: string, from: number, open: number, backslash: boolean): Token => {
		for (let i = from; i < sql.length; i++) {
			if (backslash && sql[i] === "\\") i++;
			else if (sql[i] === mark) {
				if (sql[i + 1] === mark) i++;
				else return { start: at, end: i + 1, kind: "text", open, close: 1, backslash };
			}
		}
		return { start: at, end: sql.length, kind: "text", open, close: 0, backslash };
	};

	if ((char === "e" || char === "E") && next === "'" && dialect === "postgres") return quoted("'", at + 2, 2, true);
	if (char === "'") return quoted("'", at + 1, 1, dialect === "mysql");
	if (char === '"') return quoted('"', at + 1, 1, dialect === "mysql");
	if (char === "`" && dialect !== "postgres") return quoted("`", at + 1, 1, false);
	if (char === "[" && dialect === "sqlite") return until("]", at + 1, "text", 1);
	if (char === "$" && dialect === "postgres") {
		const tag = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(at, at + 70))?.[0];
		if (tag) return until(tag, at + tag.length, "text", tag.length);
	}
	const line = (open: number): Token => {
		const token = until("\n", at + open, "comment", open);
		return token.close ? token : { ...token, close: 0 };
	};
	// MySQL wants white space after `--`; without it, it is two minus signs.
	if (char === "-" && next === "-" && (dialect !== "mysql" || /^\s?$/.test(sql[at + 2] ?? ""))) return line(2);
	if (char === "#" && dialect === "mysql") return line(1);
	if (char === "/" && next === "*") {
		if (dialect !== "postgres") return until("*/", at + 2, "comment", 2);
		let depth = 1;
		for (let i = at + 2; i < sql.length; i++) {
			if (sql.startsWith("/*", i)) (depth++, i++);
			else if (sql.startsWith("*/", i) && (i++, --depth === 0)) return { start: at, end: i + 1, kind: "comment", open: 2, close: 2 };
		}
		return { start: at, end: sql.length, kind: "comment", open: 2, close: 0 };
	}
	const run = (from: number, pattern: RegExp): Token => {
		let end = from;
		while (end < sql.length && pattern.test(sql[end]!)) end++;
		return { start: at, end, kind: "other", open: 0, close: 0 };
	};
	if (/[0-9]/.test(char)) return run(at + 1, /[\p{L}\p{N}_.]/u);
	if (WORD_START.test(char)) return run(at + 1, WORD);
	return { start: at, end: at + 1, kind: "other", open: 0, close: 0 };
}

function sqlTokens(sql: string, dialect: SqlDialect): Token[] {
	const tokens: Token[] = [];
	for (let at = 0; at < sql.length; ) {
		if (/\s/.test(sql[at]!)) {
			at++;
			continue;
		}
		const token = tokenAt(sql, at, dialect);
		tokens.push(token);
		at = token.end;
	}
	return tokens;
}

function* occurrences(text: string, part: string): Generator<number> {
	for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) yield at;
}

/** Letters, digits, `_` and `.` never leave the token they are in. */
const PLAIN = /^[\p{L}\p{N}_.]*$/u;
const SORT = String.raw`(?:-?\d+(?:\.\d+)?|[\p{L}_][\p{L}\p{N}_$]*(?:\.[\p{L}_][\p{L}\p{N}_$]*)*)(?:[ \t]+(?:asc|desc))?(?:[ \t]+nulls[ \t]+(?:first|last))?`;
/**
 * `created_at desc, id`, `1,2,3`: what an app takes from its own list and puts
 * in a query on purpose. On one line: a line break ends a `--` comment.
 */
const LIST = new RegExp(`^${SORT}(?:[ \\t]*,[ \\t]*${SORT})*$`, "iu");

/** Quotes alone can end a text, but say nothing after it. */
const QUOTES = /^['"`]*$/;

/** The form of an input to look for in queries, or null when it can do no harm in one. */
export function sqlCandidate(input: string): string | null {
	const text = input.trim().toLowerCase();
	return text.length < 3 || PLAIN.test(text) || QUOTES.test(text) || (text.length <= 500 && LIST.test(text)) ? null : text;
}

/** One query, split into tokens once however many inputs are looked for in it. */
export class SqlText {
	private readonly sql: string;
	private tokens: Token[] | null = null;

	constructor(
		query: string,
		private readonly dialect: SqlDialect,
	) {
		const text = query.toLowerCase();
		// Lower case can change the length of a few letters; then compare as written.
		this.sql = text.length === query.length ? text : query;
	}

	includes(candidate: string): boolean {
		return this.sql.includes(candidate);
	}

	/** Whether `candidate` (from `sqlCandidate`) is part of this query's code. */
	injectedBy(candidate: string): boolean {
		const { sql } = this;
		if (!sql.includes(candidate)) return false;
		const tokens = (this.tokens ??= sqlTokens(sql, this.dialect));
		let at = 0;
		for (const start of occurrences(sql, candidate)) {
			const end = start + candidate.length;
			while (at < tokens.length && tokens[at]!.end <= start) at++;
			const token = tokens[at];
			if (!token || token.start > start || token.end < end) return true;
			if (token.kind === "other") continue;
			if (start < token.start + token.open || end > token.end - token.close) return true;
			// `name = 'x\' AND ...`: the input ends in a backslash that takes the closing quote away.
			if (token.backslash && candidate.endsWith("\\") && /['"]/.test(sql[end] ?? "")) {
				let slashes = 0;
				for (let i = end - 1; sql[i] === "\\"; i--) slashes++;
				if (slashes % 2) return true;
			}
		}
		return false;
	}
}

const SHELL_CODE = /[;&|`$()<>\n\r*?{}~#'"\\![\]]/;

/** The form of an input to look for in shell commands, or null when it can do no harm in one. */
export function shellCandidate(input: string): string | null {
	const text = input.trim();
	return text.length < 2 || !SHELL_CODE.test(text) ? null : text;
}

/** Whether `candidate` (from `shellCandidate`) is part of this command's code (POSIX shells). */
export function injectsShell(command: string, candidate: string): boolean {
	if (!command.includes(candidate)) return false;
	// The quotes around each character: none, single, double, or escaped by a backslash.
	const around: string[] = [];
	let quote = "";
	for (let i = 0; i < command.length; i++) {
		const char = command[i]!;
		if (quote === "'") {
			around.push("'");
			if (char === "'") quote = "";
		} else if (char === "\\" && i + 1 < command.length) {
			around.push(quote, "\\");
			i++;
		} else {
			around.push(quote);
			if (char === '"') quote = quote ? "" : '"';
			else if (char === "'" && !quote) quote = "'";
		}
	}
	for (const start of occurrences(command, candidate)) {
		for (let i = start; i < start + candidate.length; i++) {
			const char = command[i]!;
			const state = around[i];
			if (state === "\\") continue;
			if (state === "'" ? char === "'" : state === '"' ? /["$`]/.test(char) : SHELL_CODE.test(char)) return true;
		}
	}
	return false;
}

export interface PathCandidate {
	/** What is left of the input once it climbed out: `etc/passwd`. */
	tail: string;
	/** The input was a whole path of its own: `/etc/passwd`. */
	absolute: boolean;
}

/** `.` and `..` worked out, `/` between the parts. Keeps leading `..`. */
function resolveDots(path: string): string {
	const out: string[] = [];
	for (const part of path.split("/")) {
		if (!part || part === ".") continue;
		if (part === ".." && out.length && out[out.length - 1] !== "..") out.pop();
		else out.push(part);
	}
	return out.join("/");
}
const slashes = (path: string): string => path.replace(/\\/g, "/");

/** Set for an input that leaves the folder it is put in. `whole`: also when it names a path from the root. */
export function pathCandidate(input: string, whole = true): PathCandidate | null {
	if (input.length < 4 || input.length > 4096 || !/[/\\]/.test(input)) return null;
	const path = slashes(input.trim());
	if (path.includes("..")) {
		// A leading name (`user-../..`) or slash does not keep it in.
		const resolved = resolveDots(path);
		const tail = resolved.replace(/^(?:\.\.\/)+/, "");
		return resolved.startsWith("../") && tail && tail !== ".." ? { tail, absolute: false } : null;
	}
	const absolute = whole && /^\/[^/]+\/./.test(path);
	return absolute ? { tail: resolveDots(path), absolute: true } : null;
}

/** Whether the visitor chose which folder this path is in. */
export function escapesFolder(path: string, candidate: PathCandidate): boolean {
	const resolved = `/${resolveDots(slashes(path))}`;
	return candidate.absolute ? resolved.startsWith(`/${candidate.tail}`) : resolved.includes(`/${candidate.tail}`);
}

export interface CollectedInput {
	/** Where in the source it was: `user.name`. */
	key: string;
	value: string;
}

const MAX_INPUTS = 10_000;
const MAX_DEPTH = 20;

/** Every string in a parsed body or query, and every name of a field: apps put those in queries too. */
export function collectInputs(source: unknown, out: CollectedInput[] = [], key = "", depth = 0): CollectedInput[] {
	if (out.length >= MAX_INPUTS || depth > MAX_DEPTH) return out;
	if (typeof source === "string") {
		if (source) out.push({ key, value: source });
	} else if (Array.isArray(source)) {
		for (const item of source) collectInputs(item, out, key, depth + 1);
	} else if (source && typeof source === "object" && !ArrayBuffer.isView(source)) {
		for (const [name, value] of Object.entries(source)) {
			// The visitor chooses the names too: only one that says nothing by itself is recorded.
			const shown = /^[\w-]{1,40}$/.test(name) ? name : "*";
			const inner = key ? `${key}.${shown}` : shown;
			if (!PLAIN.test(name) && out.length < MAX_INPUTS) out.push({ key: key ? `${key}.*` : "*", value: name });
			collectInputs(value, out, inner, depth + 1);
		}
	}
	return out;
}
