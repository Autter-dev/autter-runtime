import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { behaviorStepOf, behaviorStepsTableDDL, stepRoute, type BehaviorStep } from "./behavior-steps.js";
import { ClickHouseStore, DEDUP_TABLES } from "./clickhouse.js";
import { COMPAT_MANIFEST } from "./compat.js";
import { loadConfig, type IngesterConfig, type StaticIngestKey } from "./config.js";
import { MIGRATIONS } from "./migrations.js";
import {
	isSyntheticUserAgent,
	normalizeBrowserPayload,
	parseBrowserPayload,
	type BrowserPayload,
} from "./normalize-browser.js";
import { createIngesterApp } from "./server.js";
import type { IngestContext } from "./types.js";

/**
 * Behaviour steps (RU-15) and synthetic sessions (RU-17), ingester side:
 * an `autter:step` track_event becomes a runtime_behavior_steps row (never a
 * usage counter), validated field by field with its routes templated again;
 * a synthetic payload stores no session, usage event, goal or step, and its
 * errors are tagged.
 */

const AT = "2026-12-01T10:00:05.000Z";
const CONTEXT = { from: "/orders/:id", to: "/cart", control: "click:open-cart", dwell: "3-10s", actions: "2-3", viewport: "laptop", n: 1 };
const step = (context: Record<string, unknown> = CONTEXT) => ({ type: "track_event" as const, timestamp: AT, message: "", name: "autter:step", context });

function payload(events: unknown[], extra: Record<string, unknown> = {}): BrowserPayload {
	const parsed = parseBrowserPayload({ version: 1, sessionId: "s_abc", service: "web", environment: "production", release: "r1", sdk: "1.12.0", events, ...extra });
	assert.ok(parsed.success);
	assert.equal(parsed.data.invalidEvents, 0);
	return parsed.data.payload;
}

test("a step becomes a row with every field, and is not counted as event:autter:step", () => {
	const result = normalizeBrowserPayload(payload([step(), { type: "track_event", timestamp: AT, name: "checkout_opened" }]));
	assert.deepEqual(result.steps, [{
		service: "web",
		environment: "production",
		release: "r1",
		sessionId: "s_abc",
		occurredAt: new Date(AT),
		stepIndex: 1,
		fromRoute: "/orders/:id",
		toRoute: "/cart",
		control: "click:open-cart",
		dwell: "3-10s",
		actions: "2-3",
		viewport: "laptop",
	} satisfies BehaviorStep]);
	assert.deepEqual(result.metricPoints.map((point) => [point.route, point.requestCount]), [["event:checkout_opened", 1]]);
	assert.deepEqual(result.occurrences, []);
});

test("entry and exit steps: from or to empty, entry without dwell", () => {
	const entry = { ...CONTEXT, from: "", dwell: "", control: "", actions: "0", n: 0 };
	const exit = { ...CONTEXT, to: "", n: 2 };
	const { steps } = normalizeBrowserPayload(payload([step(entry), step(exit)]));
	assert.deepEqual(steps.map((s) => [s.stepIndex, s.fromRoute, s.toRoute, s.dwell]), [[0, "", "/cart", ""], [2, "/orders/:id", "", "3-10s"]]);
});

test("a step out of shape is dropped whole, and never counted", () => {
	const bad: Array<[string, Record<string, unknown> | undefined]> = [
		["no context", undefined],
		["both routes empty", { ...CONTEXT, from: "", to: "", dwell: "" }],
		["a route that is not a path", { ...CONTEXT, to: "https://evil.test/x" }],
		["a route that is a number", { ...CONTEXT, from: 7 }],
		["a dwell in milliseconds", { ...CONTEXT, dwell: 4200 }],
		["an unknown dwell", { ...CONTEXT, dwell: "5s" }],
		["a dwell on an entry step", { ...CONTEXT, from: "", dwell: "<1s" }],
		["no dwell after a route", { ...CONTEXT, dwell: "" }],
		["actions as a count", { ...CONTEXT, actions: 3 }],
		["unknown actions", { ...CONTEXT, actions: "9+" }],
		["a pixel width", { ...CONTEXT, viewport: "1280" }],
		["an unknown viewport", { ...CONTEXT, viewport: "watch" }],
		["a control with text", { ...CONTEXT, control: "click:Save Settings" }],
		["a control in another group", { ...CONTEXT, control: "hover:menu" }],
		["a control too long", { ...CONTEXT, control: "click:" + "a".repeat(160) }],
		["a negative index", { ...CONTEXT, n: -1 }],
		["a fractional index", { ...CONTEXT, n: 1.5 }],
		["an index as text", { ...CONTEXT, n: "1" }],
		["an index past UInt32", { ...CONTEXT, n: 2 ** 32 }],
	];
	for (const [what, context] of bad) {
		const event = context ? step(context) : { type: "track_event", timestamp: AT, message: "", name: "autter:step" };
		const result = normalizeBrowserPayload(payload([event]));
		assert.deepEqual(result.steps, [], what);
		assert.deepEqual(result.metricPoints, [], `${what}: not counted either`);
	}
	// No session id: nothing to order the steps by.
	const parsed = parseBrowserPayload({ version: 1, service: "web", environment: "production", events: [step()] });
	assert.ok(parsed.success);
	assert.deepEqual(normalizeBrowserPayload(parsed.data.payload).steps, []);
	// Extra context keys are not stored: only the whitelisted columns exist.
	const extra = normalizeBrowserPayload(payload([step({ ...CONTEXT, text: "Pay now", email: "a@b.test" })])).steps;
	assert.equal(extra.length, 1);
	assert.ok(!JSON.stringify(extra).includes("Pay now"));
	assert.ok(!JSON.stringify(extra).includes("a@b.test"));
});

test("routes are templated again with the stricter rules: an old or modified SDK cannot store ids, emails or tokens", () => {
	const vectors: Array<[string, string]> = [
		["/orders/482913/items/9f3c2a1b4d5e6f70", "/orders/:id/items/:id"],
		["/commit/deadbeef", "/commit/:id"],
		["/users/jane.doe@example.test/settings", "/users/:id/settings"],
		["/users/jane%40example.test", "/users/:id"],
		["/search/red shoes", "/search/:id"],
		["/t/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln", "/t/:id"],
		["/t/YWxhZGRpbjpvcGVuc2VzYW1l==", "/t/:id"],
		["/call/+15550100", "/call/:id"],
		["/order-123456/edit", "/:id/edit"],
		["/invite/QwErTyUiOpAsDfGhJkLzX", "/invite/:id"],
		["/cart?coupon=SECRET#token=abc", "/cart"],
		["/users/123e4567-e89b-12d3-a456-426614174000", "/users/:id"],
		["/docs/getting-started", "/docs/getting-started"],
		["/orders/:id", "/orders/:id"],
		["", ""],
	];
	for (const [raw, expected] of vectors) assert.equal(stepRoute(raw), expected, raw);
	assert.equal(stepRoute("orders/1"), null);
	assert.equal(stepRoute("/" + "abc/".repeat(100))!.length, 300);
});

test("a synthetic payload stores no session, usage event, goal or step; errors stay, tagged, and still count", () => {
	const events = [
		{ type: "session_start", timestamp: AT },
		{ type: "track_event", timestamp: AT, name: "goal:signup" },
		{ type: "track_event", timestamp: AT, name: "checkout_opened" },
		step(),
		{ type: "exception", timestamp: AT, message: "boom", route: "/cart" },
		{ type: "outcome", timestamp: AT, name: "payment", message: "declined", route: "/pay" },
		{ type: "timing", timestamp: AT, name: "browser.longtask", durationMs: 300 },
	];
	const marks: Array<[string, BrowserPayload, { synthetic?: boolean }]> = [
		["the envelope", payload(events, { synthetic: true }), {}],
		["an event's context (an older relay)", payload(events.map((event) => event.type === "exception" ? { ...event, context: { "autter.synthetic": true } } : event)), {}],
		["the caller (a direct request's User-Agent)", payload(events), { synthetic: true }],
	];
	for (const [what, input, options] of marks) {
		const result = normalizeBrowserPayload(input, options);
		assert.deepEqual(result.steps, [], what);
		assert.equal(result.metricPoints.reduce((sum, point) => sum + point.sessionCount, 0), 0, `${what}: no session counted`);
		assert.ok(!result.metricPoints.some((point) => point.route.startsWith("event:")), `${what}: no usage counter`);
		// Everything else exactly as before: the error counts, the timing is kept.
		assert.deepEqual(result.metricPoints.map((point) => [point.route, point.errorCount, point.requestCount]).sort(), [["/cart", 1, 0], ["/pay", 1, 0], ["browser.longtask", 0, 1]], what);
		assert.deepEqual(result.occurrences.map((o) => o.errorType), ["Error", "OutcomeFailure"], what);
		for (const occurrence of result.occurrences) assert.equal(occurrence.attributes?.["autter.synthetic"], true, what);
	}
	// The same events from a real browser: everything counted, nothing tagged.
	const real = normalizeBrowserPayload(payload(events));
	assert.equal(real.steps.length, 1);
	assert.equal(real.metricPoints.reduce((sum, point) => sum + point.sessionCount, 0), 1);
	assert.deepEqual(real.metricPoints.filter((point) => point.route.startsWith("event:")).map((point) => point.route).sort(), ["event:checkout_opened", "event:goal:signup"]);
	for (const occurrence of real.occurrences) assert.equal(occurrence.attributes?.["autter.synthetic"], undefined);
});

test("synthetic on the envelope must be a boolean; anything else is ignored, never a refusal", () => {
	for (const value of ["true", 1, {}, null]) {
		const parsed = parseBrowserPayload({ version: 1, service: "web", environment: "production", synthetic: value, events: [{ type: "session_start", timestamp: AT }] });
		assert.ok(parsed.success, JSON.stringify(value));
		assert.equal(parsed.data.payload.synthetic, undefined);
		assert.equal(normalizeBrowserPayload(parsed.data.payload).metricPoints[0]!.sessionCount, 1);
	}
});

test("the Autter walk and synthetic-check User-Agents are recognised, nothing else", () => {
	assert.equal(isSyntheticUserAgent("Mozilla/5.0 HeadlessChrome/131.0 AutterWalk/1.0"), true);
	assert.equal(isSyntheticUserAgent("AutterSyntheticCheck/2.3 (+https://autter.dev)"), true);
	for (const agent of [undefined, null, "", "Mozilla/5.0 (Macintosh) Safari/605.1.15", "node", "AutterWalker", "Autter/1.0"]) {
		assert.equal(isSyntheticUserAgent(agent), false, String(agent));
	}
});

test("behaviorStepOf reads only the autter:step name", () => {
	assert.equal(behaviorStepOf({ name: "goal:step", timestamp: AT, context: CONTEXT }, { service: "s", environment: "e", sessionId: "x" }), null);
	assert.ok(behaviorStepOf({ name: "autter:step", timestamp: AT, context: CONTEXT }, { service: "s", environment: "e", sessionId: "x" }));
});

// ── storage ────────────────────────────────────────────────────────────

test("migration 0025 creates runtime_behavior_steps idempotently, after every earlier migration", () => {
	const index = MIGRATIONS.findIndex((migration) => migration.id === "0025-behavior-steps");
	assert.equal(index, MIGRATIONS.length - 1);
	assert.equal(MIGRATIONS[index - 1]!.id, "0024-llm-cache-tokens");
	const [statement] = MIGRATIONS[index]!.statements;
	assert.equal(MIGRATIONS[index]!.statements.length, 1);
	assert.equal(statement, behaviorStepsTableDDL("{db}"));
	assert.match(statement!, /^CREATE TABLE IF NOT EXISTS \{db\}\.runtime_behavior_steps \(/);
	const body = statement!.slice(statement!.indexOf("(\n") + 2, statement!.indexOf("\n\t)"));
	const columns = [...body.matchAll(/^\s+(\w+)\s+([^\n]+?),?$/gm)].map((m) => [m[1], m[2]]);
	assert.deepEqual(columns, [
		["org_id", "String"],
		["repository_id", "String"],
		["service", "LowCardinality(String)"],
		["environment", "LowCardinality(String)"],
		["release", "String DEFAULT ''"],
		["session_id", "String"],
		["ts", "DateTime64(3, 'UTC')"],
		["step_index", "UInt32"],
		["from_route", "String DEFAULT ''"],
		["to_route", "String DEFAULT ''"],
		["control", "String DEFAULT ''"],
		["dwell", "LowCardinality(String) DEFAULT ''"],
		["actions", "LowCardinality(String) DEFAULT ''"],
		["viewport", "LowCardinality(String) DEFAULT ''"],
	]);
	assert.match(statement!, /PARTITION BY toYYYYMM\(ts\)/);
	assert.match(statement!, /ORDER BY \(org_id, repository_id, toDate\(ts\), session_id, step_index\)/);
	assert.match(statement!, /TTL toDateTime\(ts\) \+ INTERVAL 30 DAY/);
	assert.ok(DEDUP_TABLES.includes("runtime_behavior_steps"), "a retried request does not write its steps twice");
});

test("the compat manifest lists browser-behavior with its migration, and no new browser event type", () => {
	const feature = COMPAT_MANIFEST.features.find((f) => f.id === "browser-behavior");
	assert.ok(feature);
	assert.deepEqual(feature.migrations, ["0025-behavior-steps"]);
	assert.equal(feature.ingester, "1.22.0");
	assert.equal(feature.sdks["@autter/runtime-browser"], "1.12.0");
	assert.equal(feature.browserEvents, undefined);
});

/** No receipts journal: loadConfig() puts one in the OS temp dir, and a
 * byte-identical body from an earlier run would read as already written. */
function config(overrides: Partial<IngesterConfig> = {}): IngesterConfig {
	return { ...loadConfig(), clickhouseDatabase: "autter_runtime", sinkOutboxDir: null, insertReceiptsFile: null, ...overrides };
}

interface StubCall { sql: string; body: string }

async function startStub(): Promise<{ server: Server; url: string; calls: StubCall[] }> {
	const calls: StubCall[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const params = new URL(req.url!, "http://localhost").searchParams;
			calls.push({ sql: `${params.get("query") ?? ""}\n${body}`, body });
			res.writeHead(200).end("");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const CTX: IngestContext = { orgId: "org-1", repositoryId: "repo-1", scope: "server", allowedOrigins: [] };

test("fresh databases get the table from the baseline; steps insert with the tenant from the key", async (t) => {
	t.mock.method(console, "log", () => {});
	const stub = await startStub();
	try {
		const store = new ClickHouseStore(config({ clickhouseUrl: stub.url }));
		await store.ensureSchema();
		const create = stub.calls.find((c) => /CREATE TABLE IF NOT EXISTS autter_runtime\.runtime_behavior_steps/.test(c.sql));
		assert.ok(create, "baseline CREATE for runtime_behavior_steps");
		assert.ok(create.sql.includes(behaviorStepsTableDDL("autter_runtime")));
		const [row] = normalizeBrowserPayload(payload([step()])).steps;
		await store.insertBehaviorSteps(CTX, [row!]);
		const insert = stub.calls.find((c) => /INSERT INTO autter_runtime\.runtime_behavior_steps/.test(c.sql));
		assert.ok(insert, "an INSERT was sent");
		assert.deepEqual(JSON.parse(insert.body.trim()), {
			org_id: "org-1",
			repository_id: "repo-1",
			service: "web",
			environment: "production",
			release: "r1",
			session_id: "s_abc",
			ts: AT,
			step_index: 1,
			from_route: "/orders/:id",
			to_route: "/cart",
			control: "click:open-cart",
			dwell: "3-10s",
			actions: "2-3",
			viewport: "laptop",
		});
	} finally {
		await new Promise<void>((resolve) => {
			stub.server.close(() => resolve());
			stub.server.closeAllConnections();
		});
	}
});

// ── the /v1/browser route ──────────────────────────────────────────────

const SERVER_KEY = "autter_rt_steps";
const CLIENT_KEY = "autter_rtc_steps";
const ORIGIN = "https://app.test";
const KEYS: StaticIngestKey[] = [
	{ key: SERVER_KEY, orgId: "org-s", repositoryId: "repo-s" },
	{ key: CLIENT_KEY, orgId: "org-s", repositoryId: "repo-s", scope: "client", allowedOrigins: [ORIGIN] },
];

async function start(t: { after(fn: () => unknown): void }) {
	const ingester = createIngesterApp(config({ clickhouseUrl: "http://127.0.0.1:1", ingestKeys: KEYS }));
	const { app, store, drops, collapse } = ingester;
	const stub = store as unknown as Record<string, unknown>;
	for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(store))) {
		if (name.startsWith("insert")) stub[name] = async () => {};
	}
	stub.ensureSchema = async () => {};
	stub.recentOccurrenceTraceIds = async () => new Set();
	stub.probe = async () => ({ state: "up", checkedAt: new Date().toISOString(), latencyMs: 1 });
	const written: Record<string, unknown[]> = {};
	const keep = (table: string) => async (_ctx: unknown, rows: unknown[]) => {
		(written[table] ??= []).push(...rows);
	};
	stub.insertBehaviorSteps = keep("steps");
	stub.insertMetricPoints = keep("metrics");
	stub.insertOccurrences = keep("occurrences");
	const server = app.listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	t.after(() => new Promise<void>((resolve) => {
		void collapse.stop().then(() => drops.stop());
		ingester.sink?.stop();
		server.close(() => resolve());
		server.closeAllConnections();
	}));
	return { base, written };
}

const BODY = {
	version: 1,
	sessionId: "s_abc",
	service: "web",
	environment: "production",
	sdk: "1.12.0",
	events: [
		{ type: "session_start", timestamp: AT },
		step(),
		{ type: "track_event", timestamp: AT, name: "goal:signup" },
		{ type: "exception", timestamp: AT, message: "boom", route: "/cart" },
	],
};

test("/v1/browser writes steps to runtime_behavior_steps and keeps them out of runtime_metrics_1m", async (t) => {
	const app = await start(t);
	const res = await fetch(`${app.base}/v1/browser`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${SERVER_KEY}` },
		body: JSON.stringify(BODY),
	});
	assert.equal(res.status, 202);
	assert.match(res.headers.get("x-autter-ingest") ?? "", /behavior_steps=1/);
	assert.equal(app.written.steps?.length, 1);
	const routes = (app.written.metrics as Array<{ route: string }>).map((point) => point.route).sort();
	assert.deepEqual(routes, ["", "/cart", "event:goal:signup"]);
});

test("/v1/browser direct from a browser with an Autter walk User-Agent: no session, goal or step; the error is kept, tagged", async (t) => {
	const app = await start(t);
	const res = await fetch(`${app.base}/v1/browser?key=${CLIENT_KEY}`, {
		method: "POST",
		headers: { "content-type": "text/plain", origin: ORIGIN, "user-agent": "Mozilla/5.0 HeadlessChrome/131.0 AutterWalk/1.0" },
		body: JSON.stringify(BODY),
	});
	assert.equal(res.status, 202);
	assert.equal(app.written.steps, undefined);
	const metrics = app.written.metrics as Array<{ route: string; sessionCount: number; errorCount: number }>;
	assert.deepEqual(metrics.map((point) => [point.route, point.sessionCount, point.errorCount]), [["/cart", 0, 1]]);
	const [occurrence] = app.written.occurrences as Array<{ attributes: Record<string, unknown> }>;
	assert.equal(occurrence!.attributes["autter.synthetic"], true);
});

test("/v1/browser through a relay: the relay's own User-Agent marks nothing; the envelope mark does", async (t) => {
	const app = await start(t);
	const post = (body: unknown) => fetch(`${app.base}/v1/browser`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${SERVER_KEY}`, "user-agent": "AutterWalk/1.0" },
		body: JSON.stringify(body),
	});
	assert.equal((await post(BODY)).status, 202);
	assert.equal(app.written.steps?.length, 1, "a server key: the User-Agent is the relay's, not the browser's");
	assert.equal((await post({ ...BODY, synthetic: true })).status, 202);
	assert.equal(app.written.steps?.length, 1, "no step from the marked payload");
});
