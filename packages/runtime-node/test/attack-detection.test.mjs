import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { after, before, test } from "node:test";
import express from "express";
import Fastify from "fastify";
import Koa from "koa";
import {
	autterAccessRules, autterDecoys, autterFastify, autterInjection, autterRateLimit, autterRequests,
	initAutterLogging, withRuntimeRequest,
} from "../dist/index.js";
import { captureRuntime, memorySink } from "../dist/testing.js";

const ATTACKER = "203.0.113.9";
const KEY = "autter_rt_test_key_0123456789";
const sink = memorySink();
let logging;
before(() => {
	logging = initAutterLogging({ service: "test", apiKey: KEY, endpoint: "http://127.0.0.1:1", logging: { minLevel: "error", sinks: [sink] } });
});
after(() => logging?.shutdown?.());

async function listen(handler) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => (server.close(r), server.closeAllConnections())) };
}

/** Every one has GET /orders/:id (403), POST /api/login (401), and a 404 of its own. */
const servers = {
	express: (attackDetection) => {
		const app = express();
		app.set("trust proxy", 1);
		app.use(autterRequests({ attackDetection }));
		app.get("/orders/:id", (_req, res) => res.status(403).end());
		app.get("/items/:id", (_req, res) => res.status(404).end());
		app.post("/api/login", (_req, res) => res.status(401).end());
		return listen(app);
	},
	"express, behind a catch-all route": (attackDetection) => {
		const app = express();
		app.set("trust proxy", 1);
		app.use(autterRequests({ attackDetection }));
		app.get("/orders/:id", (_req, res) => res.status(403).end());
		app.get("/items/:id", (_req, res) => res.status(404).end());
		app.post("/api/login", (_req, res) => res.status(401).end());
		app.all("*", (_req, res) => res.status(404).end());
		return listen(app);
	},
	fastify: async (attackDetection) => {
		const app = Fastify({ trustProxy: "127.0.0.1" });
		app.register(autterFastify, { attackDetection });
		app.get("/orders/:id", async (_req, reply) => reply.code(403).send());
		app.get("/items/:id", async (_req, reply) => reply.code(404).send());
		app.post("/api/login", async (_req, reply) => reply.code(401).send());
		return { url: await app.listen({ port: 0, host: "127.0.0.1" }), close: () => app.close() };
	},
	"koa, wrapped": (attackDetection) => {
		const app = new Koa();
		const summaries = autterRequests({
			attackDetection: attackDetection && { clientAddress: (req) => req.headers["x-forwarded-for"]?.split(",").at(-1)?.trim() },
		});
		app.use((ctx, next) => new Promise((resolve, reject) => summaries(ctx.req, ctx.res, (e) => (e ? reject(e) : resolve(next())))));
		app.use((ctx) => {
			ctx.status = ctx.path.startsWith("/orders/") ? 403 : ctx.path === "/api/login" ? 401 : 404;
		});
		return listen(app.callback());
	},
};

const summariesOf = (runtime) => runtime.events.filter((e) => e.attributes["autter.operation.kind"] === "request").map((e) => e.attributes);
const NEW = ["autter.visitor", "autter.request.unmatched", "autter.request.path", "autter.request.auth"];

const hashes = new Set();
for (const [name, start] of Object.entries(servers))
	test(`${name}: summaries say who, whether a route matched, and sign-ins`, async () => {
		const runtime = captureRuntime();
		const server = await start(true);
		try {
			const ask = (path, method = "GET", ip = ATTACKER) => fetch(server.url + path, { method, headers: { "x-forwarded-for": ip } });
			await ask("/orders/17");
			await ask("/api/login", "POST");
			await ask("/old/backup/12?token=abc");
			await ask("/items/9");
			await ask("/orders/17", "GET", "198.51.100.7");
			await new Promise((r) => setTimeout(r, 20));
			const [order, login, missing, item, other] = summariesOf(runtime);
			assert.match(order["autter.visitor"], /^[0-9a-f]{32}$/);
			assert.equal(order["http.response.status_code"], 403);
			for (const one of [login, missing, item]) assert.equal(one["autter.visitor"], order["autter.visitor"]);
			assert.notEqual(other["autter.visitor"], order["autter.visitor"]);
			hashes.add(order["autter.visitor"]);
			assert.equal(login["autter.request.auth"], true);
			assert.equal(order["autter.request.auth"], undefined);
			assert.equal(missing["autter.request.unmatched"], true);
			// Koa doesn't say whether a route matched, so there a 404 counts as none.
			assert.equal(item["autter.request.unmatched"], name.startsWith("koa") ? true : undefined);
			assert.equal(missing["autter.request.path"] ?? missing["http.route"], "/old/backup/:id");
			assert.equal(JSON.stringify(runtime.events).includes(ATTACKER), false, "no address");
		} finally {
			await server.close();
			runtime.stop();
		}
	});

test("the same address gets the same hash in every framework, and in decoy records", async () => {
	assert.equal(hashes.size, 1);
	const runtime = captureRuntime();
	const app = express();
	app.set("trust proxy", 1);
	app.use(autterRequests({ attackDetection: true }));
	app.use(autterDecoys());
	const server = await listen(app);
	try {
		await fetch(`${server.url}/.env`, { headers: { "x-forwarded-for": ATTACKER } });
		const decoy = runtime.events.find((e) => e.attributes["autter.event.type"] === "decoy");
		assert.ok(hashes.has(decoy.attributes["autter.decoy.client"]));
	} finally {
		await server.close();
		runtime.stop();
	}
});

test("fetch handlers: an ID with clientAddress, none without", async () => {
	const runtime = captureRuntime();
	const ask = (options) =>
		withRuntimeRequest(async () => new Response(null, { status: 404 }), options)(
			new Request("http://app.test/a/b", { headers: { "fly-client-ip": ATTACKER, "x-forwarded-for": ATTACKER } }),
		);
	await ask({ attackDetection: { clientAddress: (r) => r.headers.get("fly-client-ip") } });
	await ask({ attackDetection: true });
	await ask({ attackDetection: { clientAddress: (r) => r.headers.get("fly-client-ip") }, route: "/a/:name" });
	const [known, unknown, matched] = summariesOf(runtime);
	assert.ok(hashes.has(known["autter.visitor"]));
	assert.equal(known["autter.request.unmatched"], true);
	assert.equal(unknown["autter.visitor"], undefined);
	assert.equal(matched["autter.request.unmatched"], undefined);
	runtime.stop();
});

test("an app that sees its proxy sends no ID and says so once; trusted addresses are left out", async () => {
	const runtime = captureRuntime();
	const warnings = [];
	const warn = console.warn;
	console.warn = (text) => warnings.push(String(text));
	const app = express(); // no trust proxy
	app.use(autterRequests({ attackDetection: true }));
	const proxied = await listen(app);
	const trusting = express();
	trusting.set("trust proxy", 1);
	trusting.use(autterRequests({ attackDetection: { allow: ["203.0.113.0/24"], signInPaths: ["/session"] } }));
	const server = await listen(trusting);
	try {
		for (let i = 0; i < 2; i++) await fetch(`${proxied.url}/x`, { headers: { "x-forwarded-for": ATTACKER } });
		await fetch(`${server.url}/x`, { headers: { "x-forwarded-for": ATTACKER } });
		await fetch(`${server.url}/Session`, { method: "POST", headers: { "x-forwarded-for": "198.51.100.7" } });
		await new Promise((r) => setTimeout(r, 20));
		const all = summariesOf(runtime);
		assert.equal(all[0]["autter.visitor"], undefined);
		assert.equal(warnings.filter((w) => w.includes("attack detection")).length, 1);
		assert.deepEqual(NEW.filter((key) => key in all[2]), []);
		assert.equal(all[3]["autter.request.auth"], true);
	} finally {
		console.warn = warn;
		await server.close();
		await proxied.close();
		runtime.stop();
	}
});

test("off, a summary has none of the new attributes; AUTTER_ATTACK_DETECTION=off wins over the code", async () => {
	const keys = async (attackDetection) => {
		const runtime = captureRuntime();
		const server = await servers.express(attackDetection);
		await fetch(`${server.url}/nope`, { headers: { "x-forwarded-for": ATTACKER } });
		await server.close();
		runtime.stop();
		return Object.keys(summariesOf(runtime)[0]);
	};
	const off = await keys(undefined);
	assert.deepEqual(off.filter((key) => NEW.includes(key)), []);
	const on = await keys(true);
	assert.deepEqual(on.filter((key) => !NEW.includes(key)), off, "the option only adds");
	process.env.AUTTER_ATTACK_DETECTION = "off";
	try {
		assert.deepEqual(await keys(true), off);
	} finally {
		delete process.env.AUTTER_ATTACK_DETECTION;
	}
});

test("a connection closed before the answer still says who", async () => {
	const runtime = captureRuntime();
	const app = express();
	app.set("trust proxy", 1);
	app.use(autterRequests({ attackDetection: true }));
	app.get("/slow", () => {});
	const server = await listen(app);
	try {
		await new Promise((resolve) => {
			const req = httpRequest(`${server.url}/slow`, { headers: { "x-forwarded-for": ATTACKER } });
			req.on("error", resolve);
			req.end();
			setTimeout(() => req.destroy(), 30);
		});
		await new Promise((r) => setTimeout(r, 30));
		assert.ok(hashes.has(summariesOf(runtime)[0]["autter.visitor"]));
	} finally {
		await server.close();
		runtime.stop();
	}
});

test('logging.minLevel "error" keeps every attack record', async () => {
	sink.clear?.();
	const app = express();
	app.set("trust proxy", 1);
	app.use(autterRequests({ attackDetection: true }));
	autterInjection({ respond: "watch" });
	app.use(autterAccessRules({ bots: ["tools"] }));
	app.use(autterRateLimit({ paths: { "/busy": 1 } }));
	app.get("/busy", (_req, res) => res.end());
	app.get("/read", async (req, res) => {
		const fs = await import("node:fs");
		fs.default.readFile(`/tmp/files/${req.query.name}`, () => res.end());
	});
	app.use(autterDecoys());
	const server = await listen(app);
	try {
		const ask = (path, agent = "Mozilla/5.0") => fetch(server.url + path, { headers: { "x-forwarded-for": ATTACKER, "user-agent": agent } });
		await ask("/.env");
		await ask("/busy");
		await ask("/busy");
		await ask("/busy", "curl/8.0");
		await ask("/read?name=../../../../etc/passwd");
		const types = new Set(sink.events.map((e) => e.attributes["autter.event.type"]));
		assert.deepEqual(["access_rule", "decoy", "injection", "rate_limit"].filter((type) => !types.has(type)), []);
	} finally {
		await server.close();
	}
});
