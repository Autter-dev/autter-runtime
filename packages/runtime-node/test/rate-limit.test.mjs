import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import express from "express";
import Fastify from "fastify";
import Koa from "koa";
import {
	autterFastify, autterFastifyRateLimit, autterFetchRateLimit, autterKoaRateLimit, autterRateLimit, autterRequests,
} from "../dist/index.js";
import { captureRuntime } from "../dist/testing.js";

const options = { paths: { "/login": 2 }, respond: "block" };
async function listen(handler) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => (server.close(r), server.closeAllConnections())) };
}
const servers = {
	express: () => {
		const app = express();
		app.set("trust proxy", 1);
		app.use(autterRequests());
		app.use(autterRateLimit(options));
		app.use((_req, res) => res.send("ok"));
		return listen(app);
	},
	fastify: async () => {
		const app = Fastify({ trustProxy: "127.0.0.1" });
		app.register(autterFastify);
		app.register(autterFastifyRateLimit, options);
		app.get("/*", async () => "ok");
		return { url: await app.listen({ port: 0, host: "127.0.0.1" }), close: () => app.close() };
	},
	koa: () => {
		const app = new Koa({ proxy: true, maxIpsCount: 1 });
		app.use(autterKoaRateLimit(options));
		app.use((ctx) => void (ctx.body = "ok"));
		return listen(app.callback());
	},
};

for (const [name, start] of Object.entries(servers))
	test(`${name}: one visitor over a path's limit gets 429, everybody else is served`, async () => {
		const runtime = captureRuntime({ minLevel: "error" });
		const server = await start();
		try {
			const get = async (path, ip) => fetch(server.url + path, { headers: { "x-forwarded-for": ip } });
			const seen = [];
			for (let i = 0; i < 4; i++) seen.push((await get("/login", "203.0.113.9")).status);
			assert.deepEqual(seen, [200, 200, 429, 429]);
			assert.match((await get("/login", "203.0.113.9")).headers.get("retry-after"), /^\d+$/);
			assert.equal((await get("/products", "203.0.113.9")).status, 200);
			assert.equal((await get("/login", "198.51.100.7")).status, 200);
			const records = runtime.events.filter((e) => e.attributes["autter.event.type"] === "rate_limit");
			assert.equal(records.length, 1);
			assert.equal(records[0].attributes["autter.rate_limit.path"], "/login");
			assert.equal(JSON.stringify(runtime.events).includes("203.0.113.9"), false);
			assert.equal(runtime.events.some((e) => e.attributes["http.response.status_code"] === 429), false, "no request summary");
		} finally {
			await server.close();
			runtime.stop();
		}
	});

test("fetch apps: limited with an address, never without one", async () => {
	const ask = async (app) => (await Promise.all([1, 2, 3].map(() => app(new Request("http://app.test/login", { headers: { "fly-client-ip": "203.0.113.9" } }))))).map((r) => r.status);
	const ok = () => new Response("ok");
	assert.deepEqual(await ask(autterFetchRateLimit(ok, { ...options, clientAddress: (r) => r.headers.get("fly-client-ip") })), [200, 200, 429]);
	assert.deepEqual(await ask(autterFetchRateLimit(ok, options)), [200, 200, 200]);
});

test("AUTTER_RATE_LIMIT=off wins over the code", async () => {
	process.env.AUTTER_RATE_LIMIT = "off";
	try {
		const app = autterFetchRateLimit(() => new Response("ok"), { perMinute: 1, respond: "block", clientAddress: () => "203.0.113.9" });
		for (let i = 0; i < 3; i++) assert.equal((await app(new Request("http://app.test/"))).status, 200);
	} finally {
		delete process.env.AUTTER_RATE_LIMIT;
	}
});
