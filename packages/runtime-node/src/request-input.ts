import type { IncomingMessage } from "node:http";
import {
	collectInputs,
	pathCandidate,
	shellCandidate,
	sqlCandidate,
	type CollectedInput,
	type DecoyRequest,
	type PathCandidate,
} from "@autter/runtime-core";
import { nodeDecoyRequest } from "./decoys.js";

/** One string the visitor sent, in the forms worth looking for. */
export interface InputCandidate {
	/** `query.id`, `body.user.name`. */
	from: string;
	sql: string | null;
	shell: string | null;
	path: PathCandidate | null;
}

/** Headers that say nothing an app would put in a query, or that are secret. */
const SKIPPED_HEADERS =
	/^(?:accept.*|authorization|cache-control|connection|content-(?:length|type|encoding)|cookie|host|if-.*|pragma|priority|sec-.*|te|traceparent|tracestate|transfer-encoding|upgrade.*|via)$/;

function decode(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/**
 * What the visitor sent, read when a query, command or file is about to be
 * used: by then the framework has parsed the body. Kept only in memory, for
 * as long as the request runs; none of it is ever recorded.
 */
export class RequestInput {
	/** Finished texts already reported in this request. */
	readonly reported = new Set<string>();
	private readonly prepared = new Map<unknown, InputCandidate[]>();
	private fixed: InputCandidate[] | null = null;

	constructor(
		/** For the ignore list and the visitor's address. */
		readonly request: () => DecoyRequest,
		private readonly headers: () => Iterable<[string, string]>,
		/** The parsed parts, by name. They can appear, or be replaced, while the request runs. */
		private readonly parts: () => Array<[name: string, value: unknown]>,
	) {}

	candidates(): InputCandidate[] {
		const lists = [(this.fixed ??= this.readFixed())];
		for (const [name, value] of this.parts()) {
			if (!value || (typeof value !== "object" && typeof value !== "string")) continue;
			let list = this.prepared.get(value);
			if (!list) {
				list = prepare(name, collectInputs(value));
				// Express makes a new `params` for every router.
				if (this.prepared.size < 50) this.prepared.set(value, list);
			}
			lists.push(list);
		}
		return lists.flat();
	}

	/** The URL, headers and cookies, which do not change. */
	private readFixed(): InputCandidate[] {
		const { url } = this.request();
		const [path = "", search = ""] = url.split("#")[0]!.split(/\?(.*)/s);
		const out = [
			...prepare("query", pairs(new URLSearchParams(search))),
			...prepare("path", path.split("/").map((part) => ({ key: "", value: decode(part) })), false),
			...prepare("path", [{ key: "", value: decode(path) }], false).map((one) => ({ ...one, sql: null, shell: null })),
		];
		for (const [name, value] of this.headers()) {
			if (name === "cookie")
				out.push(
					...prepare(
						"cookie",
						value.split(";").map((pair) => {
							const at = pair.indexOf("=");
							return { key: pair.slice(0, Math.max(0, at)).trim(), value: decode(pair.slice(at + 1).trim()) };
						}),
					),
				);
			else if (!SKIPPED_HEADERS.test(name)) out.push(...prepare("header", [{ key: name, value }], false));
		}
		return out;
	}
}

const pairs = (values: Iterable<[string, unknown]>): CollectedInput[] =>
	[...values].flatMap(([key, value]) => (typeof value === "string" ? [{ key, value }, { key: "*", value: key }] : []));

function prepare(source: string, inputs: readonly CollectedInput[], whole = true): InputCandidate[] {
	const out: InputCandidate[] = [];
	for (const { key, value } of inputs) {
		const sql = sqlCandidate(value);
		const shell = shellCandidate(value);
		const path = pathCandidate(value, whole);
		// A name can be anything the visitor likes, so only a plain one is recorded.
		if (sql || shell || path) out.push({ from: /^[\w.*-]{1,80}$/.test(key) ? `${source}.${key}` : source, sql, shell, path });
	}
	return out;
}

const headerPairs = (headers: IncomingMessage["headers"]): Array<[string, string]> =>
	Object.entries(headers).flatMap(([name, value]): Array<[string, string]> =>
		value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value]],
	);

/** @internal `view` is the framework's own request, when it is not the Node one (Fastify, Koa). */
export function nodeInput(req: IncomingMessage, view: object = req): RequestInput {
	const read = view as { params?: unknown; body?: unknown; ip?: unknown };
	return new RequestInput(
		() => nodeDecoyRequest(req, view === req ? undefined : read.ip),
		() => headerPairs(req.headers),
		() => [
			["params", read.params],
			["body", read.body],
		],
	);
}

/**
 * @internal A fetch `Request` gives its body only once, to the app. So the
 * app's own `json()`, `text()` and `formData()` calls also hand it over here.
 */
export function fetchInput(request: Request): RequestInput {
	const bodies: unknown[] = [];
	const keep = (value: unknown): void => {
		if (bodies.length >= 5) return;
		if (typeof value === "string") {
			bodies.push(value);
			if (value.length > 1_000_000) return;
			try {
				bodies.push(JSON.parse(value));
			} catch {
				if (value.includes("=")) bodies.push(Object.fromEntries(new URLSearchParams(value)));
			}
		} else if (typeof FormData !== "undefined" && value instanceof FormData) {
			bodies.push(pairs(value.entries()).map((one) => ({ [one.key]: one.value })));
		} else bodies.push(value);
	};
	for (const name of ["json", "text", "formData"] as const) {
		try {
			const read = request[name] as (() => Promise<unknown>) | undefined;
			if (typeof read !== "function") continue;
			Object.defineProperty(request, name, {
				configurable: true,
				writable: true,
				value: async () => {
					const value = await read.call(request);
					keep(value);
					return value;
				},
			});
		} catch {
			/* a request that cannot be changed: its body is not looked at */
		}
	}
	return new RequestInput(
		() => {
			const url = new URL(request.url, "http://localhost");
			return { method: request.method, url: url.pathname + url.search, header: (name) => request.headers.get(name) ?? undefined };
		},
		() => request.headers.entries(),
		() => bodies.map((body): [string, unknown] => ["body", body]),
	);
}
