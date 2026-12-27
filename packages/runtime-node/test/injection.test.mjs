import assert from "node:assert/strict";
import { exec, execFile } from "node:child_process";
import fs, { mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import express from "express";
import Fastify from "fastify";
import Koa from "koa";
import mysql from "mysql2";
import pg from "pg";
import {
	AutterInjectionError, autterFastify, autterInjection, autterKoaInjection, autterRequests, withRuntimeOperation, withRuntimeRequest,
} from "../dist/index.js";
import { captureRuntime } from "../dist/testing.js";

const SQL = "x' OR '1'='1";
const query = (v) => `SELECT * FROM users WHERE name = '${v}'`;
/** No server: a query that gets past the guard says what it was. */
const client = new pg.Client();
const sent = [];
client._pulseQueryQueue = () => {
	for (const one of client._queryQueue?.splice(0) ?? client.queryQueue.splice(0)) (sent.push(one.text), one.callback(null, { rows: [] }));
};

let runtime;
beforeEach(() => {
	sent.length = 0;
	runtime = captureRuntime({ minLevel: "error" });
	autterInjection({ respond: "block" });
});
afterEach(() => {
	runtime.stop();
	autterInjection({ respond: "off" });
});
const records = () => runtime.events.filter((e) => e.attributes["autter.event.type"] === "injection");
/** Runs `run(body.v)` inside a request that sent `v`. */
const during = (v, run, path = "/find") =>
	withRuntimeRequest(async (request) => {
		const body = await request.json();
		try {
			return Response.json({ value: (await run(body.v)) ?? null });
		} catch (error) {
			return Response.json({ blocked: error instanceof AutterInjectionError, code: error.code, status: error.status });
		}
	})(new Request(`http://app.test${path}`, { method: "POST", body: JSON.stringify({ v }) })).then((r) => r.json());
const BLOCKED = { blocked: true, code: "AUTTER_INJECTION_BLOCKED", status: 403 };

test("sql: an input that changes the query stops it; data and placeholders go through", async () => {
	assert.deepEqual(await during(SQL, (v) => client.query(query(v))), BLOCKED);
	assert.deepEqual(await during(SQL, (v) => client.query({ text: query(v) })), BLOCKED);
	assert.deepEqual(await during(SQL, (v) => promisify(client.query).call(client, query(v))), BLOCKED);
	assert.equal(sent.length, 0);
	await during("Tom", (v) => client.query(query(v)));
	await during(SQL, (v) => client.query("SELECT * FROM users WHERE name = $1", [v]));
	await during(SQL, () => client.query("SELECT 1"));
	assert.equal(sent.length, 3);
});

test("the record names the place and the field, never what was sent", async () => {
	await during(SQL, (v) => client.query(query(v)));
	const [record] = records();
	assert.equal(record.message, "Blocked an SQL injection through body.v");
	assert.match(record.attributes["autter.injection.at"], /test\/injection\.test\.mjs:\d+$/);
	assert.equal(record.attributes["autter.injection.driver"], "pg");
	assert.equal(/'1'='1|FROM users/.test(JSON.stringify(runtime.events)), false);
	assert.equal(runtime.events.some((e) => e.attributes["exception.type"]), false, "no error of its own");
});

test("watch mode records and lets it run; off does nothing; one record a minute for each place", async () => {
	autterInjection();
	for (let i = 0; i < 3; i++) await during(SQL, (v) => client.query(query(v)));
	assert.equal(sent.length, 3);
	assert.deepEqual(records().map((e) => e.attributes["autter.injection.action"]), ["would_block"]);
	process.env.AUTTER_INJECTION = "off";
	try {
		autterInjection({ respond: "block" });
		await during(SQL, (v) => client.query(query(v)));
		assert.equal(sent.length, 4);
	} finally {
		delete process.env.AUTTER_INJECTION;
	}
});

test("a fixed query is not blocked because a visitor typed its words", async () => {
	const fixed = "SELECT * FROM users WHERE id = $1";
	await during("a, b; c", () => client.query(fixed, [1]));
	await during("* from users", () => client.query(fixed, [1]));
	assert.equal(sent.length, 2);
});

test("only code of the request is looked at, and ignored paths and kinds are left alone", async () => {
	await client.query(query(SQL));
	assert.equal(sent.length, 1);
	assert.deepEqual(await during(SQL, (v) => withRuntimeOperation("child", () => client.query(query(v)))), BLOCKED);
	autterInjection({ respond: "block", ignore: ["/admin/**"], protect: ["shell"] });
	await during(SQL, (v) => client.query(query(v)));
	autterInjection({ respond: "block", ignore: ["/admin/**"] });
	await during(SQL, (v) => client.query(query(v)), "/admin/sql");
	assert.equal(sent.length, 3);
});

test("mysql2: a blocked query gives its connection back, with and without a callback", async (t) => {
	const server = mysql.createServer();
	const asked = [];
	server.on("connection", (c) => {
		c.on("error", () => {});
		c.serverHandshake({ protocolVersion: 10, serverVersion: "8.4.0", connectionId: 1, statusFlags: 2, characterSet: 33, capabilityFlags: 0xffffff ^ 0x800 });
		c.on("query", (sql) => {
			asked.push(sql);
			c.sequenceId = 1;
			c.writeOk();
		});
	});
	await new Promise((resolve) => server.listen(0, resolve));
	const pool = mysql.createPool({ host: "127.0.0.1", port: server._server.address().port, user: "x", connectionLimit: 1 });
	t.after(() => (pool.end(() => {}), server.close()));
	for (let i = 0; i < 3; i++) {
		assert.deepEqual(await during(SQL, (v) => pool.promise().query(query(v))), BLOCKED);
		assert.deepEqual(await during(SQL, (v) => pool.promise().execute(query(v))), BLOCKED);
		assert.deepEqual(await during(SQL, (v) => new Promise((resolve, reject) => pool.query(query(v)).on("error", reject).on("end", resolve))), BLOCKED);
		// Nobody listens: it must not end the process.
		await during(SQL, (v) => new Promise((resolve) => pool.query(query(v)).on("end", resolve)));
	}
	await during("Tom", (v) => pool.promise().query(query(v)));
	assert.deepEqual(asked, [query("Tom")]);
});

test("sqlite: a driver passed by hand", async (t) => {
	const sqlite = process.versions.node.split(".")[0] >= 24 ? await import("node:sqlite") : null;
	if (!sqlite) return t.skip("node:sqlite needs no flag from Node 24");
	const db = new sqlite.DatabaseSync(":memory:");
	db.exec("CREATE TABLE users (name TEXT); INSERT INTO users VALUES ('Tom')");
	autterInjection({ respond: "block", drivers: [sqlite.DatabaseSync] });
	assert.deepEqual(await during(SQL, (v) => db.prepare(query(v)).all()), BLOCKED);
	assert.deepEqual(await during("Tom", (v) => db.prepare(query(v)).all()), { value: [{ name: "Tom" }] });
});

test("shell: commands are looked at, arguments of a program are not", { skip: process.platform === "win32" }, async () => {
	const run = promisify(exec);
	assert.deepEqual(await during("; echo owned", (v) => run(`echo hi ${v}`)), BLOCKED);
	assert.deepEqual(await during("$(id)", (v) => run(`echo "${v}"`)), BLOCKED);
	assert.deepEqual(await during("; echo owned", (v) => promisify(execFile)("echo", ["hi", v], { shell: true })), BLOCKED);
	assert.equal((await during("; echo owned", async (v) => (await promisify(execFile)("echo", ["hi", v])).stdout)).value, "hi ; echo owned\n");
	assert.equal((await during("there", async (v) => (await run(`echo hi ${v}`)).stdout)).value, "hi there\n");
});

test("files: leaving the folder is stopped in every style of call", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "autter-injection-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(join(root, "public"));
	writeFileSync(join(root, "secret.txt"), "secret");
	writeFileSync(join(root, "public", "a.txt"), "fine");
	const calls = {
		promise: (v) => readFile(join(root, "public", v), "utf8"),
		callback: (v) => promisify(fs.readFile)(`${root}/public/${v}`, "utf8"),
		sync: (v) => fs.readFileSync(join(root, "public", v), "utf8"),
		stream: (v) => fs.createReadStream(join(root, "public", v)).toArray().then((parts) => parts.join("")),
	};
	for (const [name, call] of Object.entries(calls)) {
		assert.deepEqual(await during("../secret.txt", call), BLOCKED, name);
		assert.deepEqual(await during("a.txt", call), { value: "fine" }, name);
	}
});

const servers = {
	express: async () => {
		const app = express();
		app.use(autterRequests());
		app.use(express.json());
		app.all("/find/:name", (req, res, next) => client.query(query(req.body?.v ?? req.query.v ?? req.params.name)).then(() => res.send("ok"), next));
		app.use((error, _req, res, _next) => res.status(error.status ?? 500).end());
		return listen(app);
	},
	fastify: async () => {
		const app = Fastify();
		app.register(autterFastify);
		app.route({ method: ["GET", "POST"], url: "/find/:name", handler: async (req) => (await client.query(query(req.body?.v ?? req.query.v ?? req.params.name)), "ok") });
		return { url: await app.listen({ port: 0, host: "127.0.0.1" }), close: () => app.close() };
	},
	koa: async () => {
		const app = new Koa();
		app.on("error", () => {});
		app.use(autterKoaInjection({ respond: "block" }));
		app.use(async (ctx) => {
			let text = "";
			for await (const part of ctx.req) text += part;
			if (text) ctx.request.body = JSON.parse(text);
			await client.query(query(ctx.request.body?.v ?? ctx.query.v ?? decodeURIComponent(ctx.path.split("/").pop())));
			ctx.body = "ok";
		});
		return listen(app.callback());
	},
};
async function listen(handler) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => (server.close(r), server.closeAllConnections())) };
}
for (const [name, start] of Object.entries(servers))
	test(`${name}: input in the body, the query and the path`, async () => {
		const server = await start();
		const input = encodeURIComponent(SQL);
		const post = (v) => fetch(`${server.url}/find/x`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ v }) });
		try {
			assert.equal((await post(SQL)).status, 403);
			assert.equal((await fetch(`${server.url}/find/x?v=${input}`)).status, 403);
			assert.equal((await fetch(`${server.url}/find/${input}`)).status, 403);
			assert.equal(sent.length, 0);
			assert.equal((await post("Tom")).status, 200);
			assert.equal((await fetch(`${server.url}/find/Tom`)).status, 200);
		} finally {
			await server.close();
		}
	});

test("a request with thousands of inputs does not hold the process", async () => {
	const inputs = Array.from({ length: 20_000 }, (_, i) => `value number ${i}; --`);
	const insert = `INSERT INTO t VALUES ${inputs.map((_, i) => `($${i + 1})`).join(",")}`;
	const started = performance.now();
	await withRuntimeRequest(async (request) => {
		await request.json();
		for (let i = 0; i < 5; i++) await client.query(insert);
		return new Response();
	})(new Request("http://app.test/", { method: "POST", body: JSON.stringify(inputs) }));
	assert.equal(sent.length, 5);
	assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

after(() => client.removeAllListeners());
