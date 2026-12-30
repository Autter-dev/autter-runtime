import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import express from "express";
import Fastify from "fastify";
import Koa from "koa";
import {
	autterDecoys,
	autterFastify,
	autterFastifyDecoys,
	autterFetchDecoys,
	autterKoaDecoys,
	autterRequests,
} from "../dist/index.js";
import { captureRuntime } from "../dist/testing.js";

const SECRET = "a-test-secret-long-enough";
const ATTACKER = "203.0.113.9";
const NEIGHBOUR = "198.51.100.7";
const options = { secret: SECRET, respond: "block" };

afterEach(() => {
	delete process.env.AUTTER_DEFENCE;
	delete process.env.AUTTER_DECOYS;
	delete process.env.AUTTER_DECOY_TRAP;
});

async function listen(handler) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		close: () => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())),
	};
}
const from = (ip, headers = {}) => ({ headers: { "x-forwarded-for": ip, ...headers } });
const tokenIn = (body) => /(?:svc|int|ops|app)_[0-9a-f]{32}/.exec(body)[0];
const decoyEvents = (runtime) => runtime.events.filter((e) => e.attributes["autter.event.type"] === "decoy");

function expressApp(decoys = options) {
	const app = express();
	app.set("trust proxy", 1);
	app.use(autterRequests());
	app.get("/products", (_req, res) => res.send("products"));
	app.get("/admin/users", (_req, res) => res.send("users"));
	app.get("/wp-login.php", (_req, res) => res.send("a real page"));
	app.use(autterDecoys(decoys));
	app.use((_req, res) => res.status(404).send("app 404"));
	return app;
}
function fastifyApp() {
	const app = Fastify({ trustProxy: "127.0.0.1" });
	app.register(autterFastify);
	app.register(autterFastifyDecoys, options);
	app.get("/products", async () => "products");
	app.get("/admin/users", async () => "users");
	app.get("/wp-login.php", async () => "a real page");
	return app;
}
function koaApp() {
	const app = new Koa({ proxy: true, maxIpsCount: 1 });
	app.use(autterKoaDecoys(options));
	const pages = { "/products": "products", "/admin/users": "users", "/wp-login.php": "a real page" };
	app.use((ctx) => {
		if (pages[ctx.path]) ctx.body = pages[ctx.path];
	});
	return app;
}
const servers = {
	express: async () => listen(expressApp()),
	fastify: async () => {
		const app = fastifyApp();
		const url = await app.listen({ port: 0, host: "127.0.0.1" });
		return { url, close: () => app.close() };
	},
	koa: async () => listen(koaApp().callback()),
};

for (const [name, start] of Object.entries(servers)) {
	test(`${name}: deceive, predict, respond, for one client only`, async () => {
		const runtime = captureRuntime();
		const server = await start();
		const get = async (path, ip = ATTACKER, headers) => {
			const res = await fetch(server.url + path, from(ip, headers));
			return { status: res.status, body: await res.text(), headers: res.headers };
		};
		try {
			// A route the app has is never replaced, and an ordinary 404 stays the app's.
			assert.equal((await get("/wp-login.php")).body, "a real page");
			assert.equal((await get("/nothing-here")).status, 404);
			assert.equal(decoyEvents(runtime).length, 0);

			const file = await get("/.env");
			assert.equal(file.status, 200);
			assert.equal(file.headers.get("cache-control"), "no-store");
			assert.equal((await get("/admin/users")).status, 403, "the predicted way in is closed");
			assert.equal((await get("/products")).status, 200, "the rest of the app is not");
			assert.equal((await get("/admin/users", NEIGHBOUR)).status, 200);

			const authorization = `Bearer ${tokenIn(file.body)}`;
			assert.equal((await get("/products", ATTACKER, { authorization })).status, 403);
			assert.equal((await get("/products")).status, 403, "shut out without the key too");
			assert.equal((await get("/products", NEIGHBOUR)).status, 200);

			const actions = decoyEvents(runtime).map((e) => e.attributes["autter.decoy.action"]);
			assert.deepEqual(actions, ["took", "blocked", "used"]);
			const counted = runtime.operations.map((e) => e.attributes["http.route"]);
			assert.ok(!counted.some((route) => /env/.test(route)), "a decoy is no traffic of the app");
			assert.ok(!runtime.operations.some((e) => [403].includes(e.attributes["http.response.status_code"])));
			const text = JSON.stringify(decoyEvents(runtime));
			assert.ok(!text.includes(ATTACKER) && !text.includes(tokenIn(file.body)));
		} finally {
			await server.close();
			runtime.stop?.();
		}
	});
}

test("fetch apps: a 404 for a decoy path becomes the decoy", async () => {
	const app = autterFetchDecoys(async (request) => new Response("x", { status: new URL(request.url).pathname === "/ok" ? 200 : 404 }), {
		...options,
		clientAddress: (request) => request.headers.get("x-test-ip"),
	});
	const send = (path, headers = {}) => app(new Request(`http://app.test${path}`, { headers: { "x-test-ip": ATTACKER, ...headers } }));
	assert.equal((await send("/nope")).status, 404);
	const file = await send("/.git/config");
	assert.equal(file.status, 200);
	assert.equal((await send("/ok", { "x-api-key": tokenIn(await file.text()) })).status, 403);
	assert.equal((await send("/ok")).status, 403);
	assert.equal((await send("/ok", { "x-test-ip": NEIGHBOUR })).status, 200);
});

test("AUTTER_DEFENCE=off keeps the decoys and blocks nobody; AUTTER_DECOYS=off leaves the app as it was", async () => {
	for (const [name, status] of [["AUTTER_DEFENCE", 200], ["AUTTER_DECOYS", 404]]) {
		process.env[name] = "off";
		// A fresh engine: AUTTER_DECOYS=off must not leave an earlier one running.
		const server = await listen(expressApp());
		try {
			const file = await fetch(`${server.url}/.env`, from("203.0.113.50"));
			const body = await file.text();
			assert.equal(file.status, status, name);
			const token = status === 200 ? tokenIn(body) : "none";
			assert.equal((await fetch(`${server.url}/products`, from("203.0.113.50", { "x-api-key": token }))).status, 200, name);
		} finally {
			await server.close();
			delete process.env[name];
		}
	}
});

test("without a secret nothing is answered, and HEAD has no body", async () => {
	const bare = await listen(expressApp({ respond: "block" }));
	assert.equal((await fetch(`${bare.url}/.env`)).status, 404);
	await bare.close();
	const server = await listen(expressApp());
	const head = await fetch(`${server.url}/.env`, { method: "HEAD" });
	assert.equal(head.status, 200);
	assert.equal(await head.text(), "");
	await server.close();
});

test("an app behind a proxy it was not told about blocks nobody", async () => {
	const app = expressApp();
	app.set("trust proxy", false);
	const server = await listen(app);
	try {
		const body = await (await fetch(`${server.url}/.env`, from(ATTACKER))).text();
		assert.equal((await fetch(`${server.url}/products`, from(ATTACKER, { "x-api-key": tokenIn(body) }))).status, 200);
	} finally {
		await server.close();
	}
});

test("AUTTER_DECOY_TRAP alone opens the door to the trap in every framework, and the visit is no traffic", async () => {
	process.env.AUTTER_DECOY_TRAP = "https://trap.example";
	for (const [name, start] of Object.entries(servers)) {
		const runtime = captureRuntime();
		const app = await start();
		try {
			const get = (path, headers = {}) => fetch(app.url + path, from(ATTACKER, headers)).then(async (r) => ({ status: r.status, body: await r.text() }));
			const file = (await get("/.env")).body;
			const folder = /in the folder (ops-[0-9a-f]{20})\./.exec(file)[1];
			const told = await get(`/internal/${folder}`);
			assert.equal(told.status, 200, name);
			assert.equal(told.body, `The ops console has moved: https://trap.example/r/${folder.slice(4, 16)}\n`, name);
			assert.notEqual((await get(`/internal/${folder}`, { "upgrade-insecure-requests": "1" })).status, 200, `${name}: a browser`);
			assert.ok(decoyEvents(runtime).some((e) => e.attributes["autter.decoy.action"] === "followed"), name);
		} finally {
			await app.close();
			runtime.restore?.();
		}
	}
	const handler = autterFetchDecoys(async () => new Response("app 404", { status: 404 }), { secret: SECRET });
	const ask = async (path) => (await handler(new Request(`https://app.test${path}`))).text();
	const folder = /in the folder (ops-[0-9a-f]{20})\./.exec(await ask("/.env"))[1];
	assert.match(await ask(`/internal/${folder}`), /trap\.example\/r\//);
	process.env.AUTTER_DECOY_TRAP = "off";
	const without = autterFetchDecoys(async () => new Response("app 404", { status: 404 }), { secret: SECRET, trap: "https://trap.example" });
	assert.equal(await (await without(new Request(`https://app.test/internal/${folder}`))).text(), "app 404");
});
