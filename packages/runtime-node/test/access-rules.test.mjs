import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import express from "express";
import Fastify from "fastify";
import Koa from "koa";
import {
	autterAccessRules, autterFastify, autterFastifyAccessRules, autterFetchAccessRules, autterKoaAccessRules, autterRequests,
} from "../dist/index.js";
import { captureRuntime } from "../dist/testing.js";

const options = { bots: ["ai-training", "scanners"], blockCountries: ["KP"], countryFrom: "cloudflare", respond: "block" };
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
		app.use(autterAccessRules(options));
		app.use((_req, res) => res.send("ok"));
		return listen(app);
	},
	fastify: async () => {
		const app = Fastify({ trustProxy: "127.0.0.1" });
		app.register(autterFastify);
		app.register(autterFastifyAccessRules, options);
		app.get("/*", async () => "ok");
		return { url: await app.listen({ port: 0, host: "127.0.0.1" }), close: () => app.close() };
	},
	koa: () => {
		const app = new Koa({ proxy: true, maxIpsCount: 1 });
		app.use(autterKoaAccessRules(options));
		app.use((ctx) => void (ctx.body = "ok"));
		return listen(app.callback());
	},
};

for (const [name, start] of Object.entries(servers))
	test(`${name}: chosen bots and countries get 403, everybody else is served`, async () => {
		const runtime = captureRuntime({ minLevel: "error" });
		const server = await start();
		try {
			const status = async (headers, path = "/") =>
				(await fetch(server.url + path, { headers: { "x-forwarded-for": "203.0.113.9", "user-agent": "Mozilla/5.0 Chrome/143.0", ...headers } })).status;
			assert.equal(await status({ "user-agent": "GPTBot/1.3" }), 403);
			assert.equal(await status({ "user-agent": "GPTBot/1.3" }, "/robots.txt"), 200);
			assert.equal(await status({ "cf-ipcountry": "KP" }), 403);
			assert.equal(await status({ "cf-ipcountry": "DE" }), 200);
			assert.equal(await status({}), 200);
			const records = runtime.events.filter((e) => e.attributes["autter.event.type"] === "access_rule");
			assert.deepEqual(records.map((e) => e.attributes["autter.access.value"]), ["gptbot", "KP"]);
			assert.equal(JSON.stringify(runtime.events).includes("203.0.113.9"), false);
			assert.equal(runtime.events.some((e) => e.attributes["http.response.status_code"] === 403), false, "no request summary");
		} finally {
			await server.close();
			runtime.stop();
		}
	});

test("fetch apps, and the switch that turns the rules off without a code change", async () => {
	const ask = (app) => app(new Request("http://app.test/", { headers: { "user-agent": "sqlmap/1.8" } })).then((r) => r.status);
	const ok = () => new Response("ok");
	assert.equal(await ask(autterFetchAccessRules(ok, options)), 403);
	assert.equal(await ask(autterFetchAccessRules(ok, { ...options, respond: undefined })), 200);
	process.env.AUTTER_ACCESS_RULES = "off";
	try {
		assert.equal(await ask(autterFetchAccessRules(ok, options)), 200);
	} finally {
		delete process.env.AUTTER_ACCESS_RULES;
	}
});
