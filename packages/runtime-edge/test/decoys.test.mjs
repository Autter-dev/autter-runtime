import assert from "node:assert/strict";
import { test } from "node:test";
import { withAutter } from "../dist/index.js";

const ATTACKER = "203.0.113.9";
const tokenIn = (body) => /(?:svc|int|ops|app)_[0-9a-f]{32}/.exec(body)[0];

function worker(decoys, { handler, env = {}, minLevel, rateLimit } = {}) {
	const posts = [];
	const pending = [];
	const app = withAutter(
		{
			apiKey: "autter_rt_test_key_0123456789",
			service: "edge-api",
			endpoint: "https://ingest.test",
			decoys,
			rateLimit,
			...(minLevel ? { minLevel } : {}),
			fetch: async (_url, init) => (posts.push(JSON.parse(init.body)), new Response("{}")),
		},
		handler ?? (async (request) => new Response("app", { status: ["/products", "/admin/users"].includes(new URL(request.url).pathname) ? 200 : 404 })),
	);
	const send = async (path, { ip = ATTACKER, headers = {}, cf = {} } = {}) => {
		const request = new Request(`https://edge.test${path}`, { headers: { "cf-connecting-ip": ip, ...headers } });
		if (cf) Object.defineProperty(request, "cf", { value: cf });
		const response = await app.fetch(request, env, { waitUntil: (p) => pending.push(p) });
		return { status: response.status, body: await response.text(), headers: response.headers };
	};
	const records = async (type) => {
		await Promise.all(pending);
		return posts
			.flatMap((p) => p.resourceLogs[0].scopeLogs[0].logRecords)
			.map((r) => Object.fromEntries(r.attributes.map((a) => [a.key, Object.values(a.value)[0]])))
			.filter((a) => a["autter.event.type"] === type);
	};
	return { send, events: () => records("decoy"), limits: () => records("rate_limit"), summaries: () => records("operation") };
}

test("deceive, predict, respond on the edge", async () => {
	const { send, events, summaries } = worker({ respond: "block" }, { minLevel: "error" });
	assert.equal((await send("/nothing")).status, 404);
	const file = await send("/.env");
	assert.equal(file.status, 200);
	assert.ok(file.headers.get("x-request-id"));
	assert.equal((await send("/admin/users")).status, 403);
	assert.equal((await send("/products")).status, 200);
	assert.equal((await send("/products", { headers: { "x-api-key": tokenIn(file.body) } })).status, 403);
	assert.equal((await send("/products")).status, 403);
	assert.equal((await send("/products", { ip: "198.51.100.7" })).status, 200);
	const seen = await events();
	assert.deepEqual((await summaries()).map((s) => [s["http.route"], Number(s["http.response.status_code"])]), [["/nothing", 404], ["/products", 200], ["/products", 200]]);
	assert.deepEqual(seen.map((e) => e["autter.decoy.action"]), ["took", "blocked", "used"]);
	assert.ok(!JSON.stringify(seen).includes(ATTACKER));
	assert.ok(!JSON.stringify(seen).includes(tokenIn(file.body)));
});

test("off by default, and AUTTER_DECOYS / AUTTER_DEFENCE bindings switch it off", async () => {
	assert.equal((await worker(undefined).send("/.env")).status, 404);
	assert.equal((await worker(true, { env: { AUTTER_DECOYS: "off" } }).send("/.env")).status, 404);
	const { send } = worker({ respond: "block" }, { env: { AUTTER_DEFENCE: "off" } });
	const file = await send("/.env");
	assert.equal((await send("/products", { headers: { "x-api-key": tokenIn(file.body) } })).status, 200);
});

test("an address header is not believed where the host does not set it", async () => {
	const { send, events } = worker({ respond: "block" });
	const file = await send("/.env", { cf: null });
	assert.equal((await send("/products", { cf: null, headers: { "x-api-key": tokenIn(file.body) } })).status, 200);
	assert.equal((await events())[0]["autter.decoy.not_blocked"], "no client address");
});

test("beforeHandler answers for an app that never says 404, except paths it lists", async () => {
	let calls = 0;
	const handler = async () => (calls++, new Response("<html>", { status: 200 }));
	assert.equal((await worker(true, { handler }).send("/.env")).body, "<html>");
	const { send } = worker({ beforeHandler: true, ignore: ["/wp-login.php"] }, { handler });
	calls = 0;
	assert.match((await send("/.env")).body, /APP_ENV/);
	assert.equal(calls, 0);
	assert.equal((await send("/wp-login.php")).body, "<html>");
	assert.equal((await send("/settings")).body, "<html>");
});

test("a handler that throws still throws", async () => {
	const { send } = worker(true, { handler: async () => { throw new Error("boom"); } });
	await assert.rejects(send("/.env"), /boom/);
});

test("rate limits on the edge: 429 past the limit, one record, no summary, the same client hash as its decoys", async () => {
	const { send, events, limits, summaries } = worker(true, { rateLimit: { paths: { "/products": 2 }, respond: "block" } });
	await send("/.env");
	const seen = [];
	for (let i = 0; i < 4; i++) seen.push((await send("/products")).status);
	assert.deepEqual(seen, [200, 200, 429, 429]);
	assert.equal((await send("/products", { ip: "198.51.100.7" })).status, 200);
	const [record, ...more] = await limits();
	assert.equal(more.length, 0);
	assert.equal(record["autter.rate_limit.client"], (await events())[0]["autter.decoy.client"]);
	assert.equal((await summaries()).length, 3);
});

test("access rules: bots, and the country Cloudflare or Vercel names", async () => {
	const { withAutter } = await import("../dist/index.js");
	const worker = (accessRules) => withAutter({ service: "t", environment: "test", endpoint: "https://ingest.test", accessRules }, async () => new Response("ok"));
	const ask = async (app, headers, cf) => {
		const request = new Request("https://app.test/", { headers });
		if (cf) Object.defineProperty(request, "cf", { value: {} });
		return (await app(request, {}, { waitUntil() {} })).status;
	};
	const app = worker({ bots: ["scanners"], blockCountries: ["KP"], respond: "block" });
	assert.equal(await ask(app, { "user-agent": "nikto" }, true), 403);
	assert.equal(await ask(app, { "cf-ipcountry": "KP" }, true), 403);
	assert.equal(await ask(app, { "cf-ipcountry": "DE" }, true), 200);
	assert.equal(await ask(worker({ blockCountries: ["KP"] }), { "cf-ipcountry": "KP" }, true), 200, "watch mode");
	assert.equal(await ask(worker({ blockCountries: ["KP"], respond: "block" }), { "cf-ipcountry": "KP" }), 200, "a header nobody vouches for");
});

test("attack detection: the hash decoys carry, unmatched routes and sign-ins, only when it is on", async () => {
	const run = async (attackDetection, { env = {}, cf = {} } = {}) => {
		const posts = [];
		const pending = [];
		const app = withAutter(
			{
				apiKey: "autter_rt_test_key_0123456789", service: "edge-api", endpoint: "https://ingest.test", decoys: true, attackDetection,
				routeOf: (request) => (new URL(request.url).pathname.startsWith("/items/") ? "/items/:id" : undefined),
				fetch: async (_url, init) => (posts.push(JSON.parse(init.body)), new Response("{}")),
			},
			async () => new Response(null, { status: 404 }),
		);
		for (const [method, path] of [["GET", "/nope"], ["POST", "/api/auth/sign-in"], ["GET", "/items/a"], ["GET", "/.env"]]) {
			const request = new Request(`https://edge.test${path}`, { method, headers: { "cf-connecting-ip": ATTACKER } });
			if (cf) Object.defineProperty(request, "cf", { value: cf });
			await app.fetch(request, env, { waitUntil: (p) => pending.push(p) });
		}
		await Promise.all(pending);
		assert.ok(!JSON.stringify(posts).includes(ATTACKER));
		return posts.flatMap((p) => p.resourceLogs[0].scopeLogs[0].logRecords).map((r) => Object.fromEntries(r.attributes.map((a) => [a.key, Object.values(a.value)[0]])));
	};
	const [missing, signIn, item, decoy] = await run(true);
	assert.match(missing["autter.visitor"], /^[0-9a-f]{32}$/);
	assert.equal(decoy["autter.decoy.client"], missing["autter.visitor"]);
	assert.equal(missing["autter.request.unmatched"], true);
	assert.equal(item["autter.request.unmatched"], undefined);
	assert.equal(signIn["autter.request.auth"], true);
	const added = (records) => records.flatMap((r) => Object.keys(r)).filter((key) => /^autter\.(?:visitor|request\.(?:unmatched|auth|path))$/.test(key));
	assert.deepEqual(added(await run(undefined)), []);
	assert.deepEqual(added(await run(true, { env: { AUTTER_ATTACK_DETECTION: "off" } })), []);
	assert.equal((await run(true, { cf: null }))[0]["autter.visitor"], undefined, "no host to trust the header from");
});

test("the door to the trap, from the option or the binding, and not for a browser", async () => {
	for (const [decoys, env] of [[{ trap: "https://trap.example" }, {}], [true, { AUTTER_DECOY_TRAP: "https://trap.example" }], [{ beforeHandler: true, trap: "https://trap.example" }, {}]]) {
		const { send, events, summaries } = worker(decoys, { env });
		const folder = /in the folder (ops-[0-9a-f]{20})\./.exec((await send("/.env")).body)[1];
		const told = await send(`/internal/${folder}`);
		assert.equal(told.status, 200);
		assert.equal(told.body, `The ops console has moved: https://trap.example/r/${folder.slice(4, 16)}\n`);
		assert.equal((await send(`/internal/${folder}`, { headers: { "sec-fetch-site": "none" } })).status, 404);
		assert.deepEqual((await events()).map((e) => e["autter.decoy.action"]), ["took", "followed", "would_block"]);
		assert.equal((await summaries()).length, 1, "only the browser's 404 is traffic");
	}
	const { send } = worker(true);
	const folder = /in the folder (ops-[0-9a-f]{20})\./.exec((await send("/.env")).body)[1];
	assert.equal((await send(`/internal/${folder}`)).status, 404);
});
