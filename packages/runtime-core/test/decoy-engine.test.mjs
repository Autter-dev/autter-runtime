import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { DecoyEngine, compileAddresses, isPrivateAddress, trapOrigin } from "../dist/index.js";

const sign = (text) => createHmac("sha256", "project-secret").update(text).digest("hex");
let n = 0;
const newId = () => (++n).toString(16).padStart(12, "0");
const ATTACKER = "203.0.113.9";
const req = (url, over = {}) => {
	const headers = over.headers ?? {};
	return { method: "GET", url, address: ATTACKER, peer: ATTACKER, ...over, header: (name) => headers[name] };
};
/** One request through the engine; `found` says whether the app has the route. */
function send(engine, request, found = false, now = 0) {
	const plan = engine.plan(request, newId, now);
	if (!plan) return { events: [], status: found ? 200 : 404 };
	const start = engine.begin(plan, sign, now);
	if (start.deny) return { events: start.events, status: start.deny.status, body: start.deny.body };
	const served = found ? null : engine.answer(plan, sign, now);
	return { events: [...start.events, ...(served?.events ?? [])], status: served?.answer.status ?? (found ? 200 : 404), body: served?.answer.body };
}
const tokenIn = (body) => /(?:svc|int|ops|app)_[0-9a-f]{32}/.exec(body)[0];
const actions = (r) => r.events.map((e) => e.attributes["autter.decoy.action"]);

test("the whole story: takes the key, its next way in closes, uses the key, is shut out, and the time runs out", () => {
	const engine = new DecoyEngine({ respond: "block" });
	const taken = send(engine, req("/.env"));
	assert.equal(taken.status, 200);
	assert.equal(taken.events[0].attributes["autter.decoy.next"], "use-credential");
	assert.equal(send(engine, req("/admin/users"), true, 1).status, 403);
	assert.equal(send(engine, req("/products"), true, 1).status, 200);
	const used = send(engine, req("/products", { headers: { authorization: `Bearer ${tokenIn(taken.body)}` } }), true, 2);
	assert.equal(used.status, 403);
	assert.deepEqual(actions(used), ["used"]);
	assert.equal(used.events[0].attributes["autter.decoy.id"], taken.events[0].attributes["autter.decoy.id"]);
	assert.equal(used.events[0].attributes["autter.decoy.path"], "/.env");
	assert.equal(send(engine, req("/products"), true, 3).status, 403);
	assert.equal(send(engine, req("/products", { address: "198.51.100.7", peer: "198.51.100.7" }), true, 3).status, 200);
	assert.equal(send(engine, req("/products"), true, 16 * 60_000).status, 200);
});

test("another replica, which never planted the key, still recognises it", () => {
	const taken = send(new DecoyEngine(), req("/.env"));
	const used = send(new DecoyEngine({ respond: "block" }), req("/", { headers: { "x-api-key": tokenIn(taken.body) } }), true);
	assert.equal(used.status, 403);
	assert.equal(used.events[0].message, "A planted credential was used");
});

test("watch turns nobody away and says what it would have done", () => {
	const engine = new DecoyEngine();
	const token = tokenIn(send(engine, req("/.env")).body);
	const used = send(engine, req("/products", { headers: { "x-api-key": token } }), true, 1);
	assert.equal(used.status, 200);
	assert.deepEqual(actions(used), ["used", "would_block"]);
});

test("off records the decoys and follows nobody", () => {
	const engine = new DecoyEngine({ respond: "block" }, "off");
	const taken = send(engine, req("/.env"));
	assert.equal(taken.events[0].attributes["autter.decoy.next"], undefined);
	assert.equal(send(engine, req("/products", { headers: { "x-api-key": tokenIn(taken.body) } }), true, 1).status, 200);
});

test("a proxy, a private address, an unknown one and an allowed one are never blocked", () => {
	for (const [why, over] of [
		["address of a proxy", { headers: { "x-forwarded-for": "198.51.100.1" } }],
		["address of a proxy", { address: "172.68.10.4", peer: "10.0.0.4" }],
		["private address", { address: "10.0.0.4", peer: "10.0.0.4" }],
		["private address", { address: "::ffff:192.168.1.1" }],
		["no client address", { address: undefined }],
	]) {
		const engine = new DecoyEngine({ respond: "block" });
		const taken = send(engine, req("/.env", over));
		assert.equal(taken.events[0].attributes["autter.decoy.not_blocked"], why);
		const used = send(engine, req("/", { ...over, headers: { ...over.headers, "x-api-key": tokenIn(taken.body) } }), true, 1);
		assert.equal(used.status, 200, why);
		assert.deepEqual(actions(used), ["used"], why);
	}
	// Behind a proxy the framework knows about, the client has an address of its own.
	const engine = new DecoyEngine({ respond: "block" });
	const via = { peer: "10.0.0.4", headers: { "x-forwarded-for": ATTACKER } };
	const token = tokenIn(send(engine, req("/.env", via)).body);
	assert.equal(send(engine, req("/", { ...via, headers: { ...via.headers, "x-api-key": token } }), true, 1).status, 403);
});

test("nothing recorded holds the address, the key or the requested URL", () => {
	const engine = new DecoyEngine({ respond: "block" });
	const taken = send(engine, req("/customers-of-jane/.env?email=jane@example.com"));
	const token = tokenIn(taken.body);
	const used = send(engine, req(`/orders?key=${token}`), true, 1);
	const text = JSON.stringify([taken.events, used.events]);
	for (const secret of [ATTACKER, token, "jane", "orders"]) assert.ok(!text.includes(secret), secret);
});

test("ordinary requests cost nothing: no plan, no signature", () => {
	const engine = new DecoyEngine();
	assert.equal(engine.plan(req("/products/42", { headers: { authorization: "Bearer real", cookie: "session=abc" } }), newId, 0), null);
});

test("a scanner gets the app's own 404 once the burst is spent, and is still followed", () => {
	const engine = new DecoyEngine({ respond: "block" });
	const results = Array.from({ length: 40 }, () => send(engine, req("/server-status")));
	assert.equal(results.filter((r) => r.events.length).length, 30);
	assert.equal(results.at(-1).status, 404);
});

test("private addresses", () => {
	for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.9.9", "192.168.0.1", "100.64.0.1", "169.254.1.1", "::1", "fd00::1", "fe80::1"])
		assert.ok(isPrivateAddress(ip), ip);
	for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1", "11.0.0.1"]) assert.ok(!isPrivateAddress(ip), ip);
});

test("the same visitor finds the same key every time, on every replica; another visitor finds another", () => {
	const body = (engine, over) => send(engine, req("/.env", over)).body;
	const first = new DecoyEngine();
	const seen = body(first);
	assert.equal(body(first), seen);
	assert.equal(body(new DecoyEngine()), seen);
	assert.notEqual(body(first, { address: "198.51.100.7", peer: "198.51.100.7" }), seen);
	assert.notEqual(body(first, { address: undefined }), body(first, { address: undefined }));
});

test("nobody can be framed: a key in a link, or a decoy a page made the browser load, blocks no one", () => {
	const VICTIM = "198.51.100.7";
	const key = tokenIn(send(new DecoyEngine(), req("/.env")).body);
	const basic = `Basic ${Buffer.from(`deploy:${key}`).toString("base64")}`;
	for (const [name, url, headers] of [
		["key in a link", `/?k=${key}`, {}],
		["key in a link a browser opened", `/?k=${key}`, { "sec-fetch-site": "none" }],
		["user:password@ link", "/", { "sec-fetch-site": "cross-site", authorization: basic }],
		["header from another site", "/", { "sec-fetch-site": "cross-site", "x-api-key": key }],
		["planted cookie", "/", { referer: "https://evil.test/", cookie: `a=${key}` }],
	]) {
		const engine = new DecoyEngine({ respond: "block" });
		const over = { address: VICTIM, peer: VICTIM };
		const used = send(engine, req(url, { ...over, headers }), true, 1);
		assert.deepEqual(actions(used), ["used"], name);
		assert.ok(used.events[0].attributes["autter.decoy.not_blocked"], name);
		assert.equal(send(engine, req("/", over), true, 2).status, 200, name);
	}
	const engine = new DecoyEngine({ respond: "block" });
	for (const path of ["/.env", "/wp-login.php", "/server-status", "/phpinfo.php"])
		send(engine, req(path, { headers: { "sec-fetch-site": "same-origin", referer: "https://app.test/post/1" } }));
	assert.equal(send(engine, req("/login"), true, 1).status, 200);
	assert.equal(send(engine, req("/admin"), true, 1).status, 200);
});

test("deeper decoys only for a visitor who already touched one", () => {
	const engine = new DecoyEngine();
	for (const path of ["/assets/app.js.map", "/logs/app.log", "/api/internal/users", "/config.json"])
		assert.equal(send(engine, req(path)).status, 404, path);
	send(engine, req("/server-status"));
	for (const path of ["/assets/app.js.map", "/logs/app.log", "/api/internal/users", "/config.json"]) {
		assert.equal(send(engine, req(path), false, 1).status, 200, path);
		assert.equal(send(engine, req(path, { address: "198.51.100.7", peer: "198.51.100.7" }), false, 1).status, 404, path);
	}
	assert.equal(send(engine, req("/logs/app.log"), false, 2 * 60 * 60_000).status, 404, "forgotten after an hour");
});

test("a trusted scanner sees the app as it is", () => {
	const engine = new DecoyEngine({ respond: "block", allow: ["203.0.113.0/24"] });
	assert.deepEqual(send(engine, req("/.env")), { events: [], status: 404, body: undefined });
});

test("closing a route can't be dodged by spelling it another way", () => {
	const engine = new DecoyEngine({ respond: "block" });
	send(engine, req("/.env"));
	for (const path of ["/admin/users", "/%61dmin/users", "//admin//users", "/ADMIN/users"])
		assert.equal(send(engine, req(path), true, 1).status, 403, path);
});

test("addresses and ranges", () => {
	const invalid = [];
	const on = compileAddresses(["203.0.113.7", "10.0.0.0/8", "2001:db8::/33", "::ffff:192.0.2.0/120", "nope", "1.2.3.4/33"], (e) => invalid.push(e));
	for (const ip of ["203.0.113.7", "10.255.0.1", "2001:db8:7fff::1"]) assert.ok(on(ip), ip);
	for (const ip of ["203.0.113.8", "11.0.0.1", "2001:db8:8000::1", "2001:db9::1", "::1"]) assert.ok(!on(ip), ip);
	assert.deepEqual(invalid, ["::ffff:192.0.2.0/120", "nope", "1.2.3.4/33"]);
	assert.ok(compileAddresses(["0.0.0.0/0"])("8.8.8.8"));
});

test("a path a decoy only tells of in words is recognised by any process, and stays a 404", async () => {
	const { createHmac } = await import("node:crypto");
	const { DecoyEngine: Engine } = await import("../dist/index.js");
	const signer = (secret) => (text) => createHmac("sha256", secret).update(text).digest("hex");
	const sign = signer("a-secret-of-this-project");
	const ask = (url, headers = {}, address = "203.0.113.9") => ({ method: "GET", url, header: (name) => headers[name], address });
	const reader = new Engine();
	const id = () => "0123456789ab";
	const file = reader.answer(reader.plan(ask("/.env"), id, 0), sign, 0).answer.body;
	const folder = /in the folder (ops-[0-9a-f]{20})\./.exec(file)[1];
	assert.ok(!file.includes(`internal/`), "the path is never written out");
	const follow = (engine, request, key = sign, now = 42_000) => {
		const plan = engine.plan(request, id, now);
		if (!plan) return null;
		const { events, deny } = engine.begin(plan, key, now);
		assert.equal(deny, null);
		assert.equal(engine.answer(plan, key, now), null, "the app's own 404 answers");
		return events[0]?.attributes ?? null;
	};
	const seen = follow(reader, ask(`/internal/${folder}`));
	assert.equal(seen["autter.decoy.action"], "followed");
	assert.equal(seen["autter.decoy.after_seconds"], 42);
	assert.equal(seen["autter.decoy.path"], "/.env");
	// Another process knows neither the file nor when it was read, only that it is ours.
	const elsewhere = follow(new Engine(), ask(`/api/internal/${folder}/`));
	assert.equal(elsewhere["autter.decoy.id"], seen["autter.decoy.id"]);
	assert.equal("autter.decoy.after_seconds" in elsewhere, false);
	assert.equal(follow(new Engine(), ask(`/internal/${folder}`), signer("another-project-secret")), null);
	assert.equal(follow(new Engine(), ask("/internal/ops-0123456789ab00000000")), null);
	assert.equal(follow(new Engine(), ask(`/internal/${folder}`, { referer: "https://elsewhere.test" })), null, "a page can cause it");
	assert.equal(follow(new Engine(), ask(`/${folder}`)), null);
});

const TRAP = "https://trap.example";
const folderIn = (body) => /in the folder (ops-[0-9a-f]{20})\./.exec(body)[1];

test("the trap: whoever opens the folder is told where the console is, once the folder is ours", () => {
	const engine = new DecoyEngine({ trap: TRAP });
	const file = send(engine, req("/.env"));
	const id = file.events[0].attributes["autter.decoy.id"];
	const path = `/internal/${folderIn(file.body)}`;
	const told = send(engine, req(path));
	assert.equal(told.status, 200);
	assert.equal(told.body, `The ops console has moved: ${TRAP}/r/${id}\n`);
	assert.deepEqual(actions(told), ["followed", "would_block"], "the same records as without a trap");
	assert.ok(!JSON.stringify(told.events).includes("trap.example"));
	assert.equal(send(new DecoyEngine({ trap: TRAP }), req(path)).status, 200, "any process answers");
	assert.equal(send(engine, req("/internal/ops-0123456789ab00000000")).status, 404, "a made-up folder");
	assert.equal(send(engine, req(path), true).status, 200, "a route of the app itself wins");
	assert.equal(send(engine, req(path), true).body, undefined);
	assert.equal(send(new DecoyEngine(), req(path)).status, 404, "no trap, no answer");
});

test("the trap: nobody is told who may have been led there, or is trusted", () => {
	const engine = new DecoyEngine({ trap: TRAP, allow: ["198.51.100.0/24"], ignore: ["/v2/**"] });
	const folder = folderIn(send(engine, req("/.env")).body);
	const path = `/internal/${folder}`;
	for (const headers of [
		{ "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
		{ "sec-fetch-site": "same-origin" },
		{ "upgrade-insecure-requests": "1" },
		{ referer: "https://mail.test/" },
		{ origin: "https://elsewhere.test" },
		{ host: "trap.example" },
	])
		assert.equal(send(engine, req(path, { headers })).status, 404, JSON.stringify(headers));
	for (const over of [{ method: "HEAD" }, { method: "POST" }, { address: "198.51.100.7" }])
		assert.equal(send(engine, req(path, over)).status, 404, JSON.stringify(over));
	assert.equal(send(engine, req(`/v2/internal/${folder}`)).status, 404, "a path the app keeps for itself");
	assert.equal(send(engine, req(path, { headers: { "sec-fetch-mode": "cors" } })).status, 200, "Node's fetch sends this header");
});

test("the trap: a visitor who is shut out of the app is still told, and nobody else is", () => {
	const engine = new DecoyEngine({ respond: "block", trap: TRAP });
	const path = `/internal/${folderIn(send(engine, req("/.env")).body)}`;
	assert.equal(send(engine, req("/internal/users"), true, 1).status, 403);
	const told = send(engine, req(path), false, 2);
	assert.equal(told.status, 200);
	assert.match(told.body, /trap\.example/);
	assert.equal(send(engine, req(path, { method: "POST" }), false, 3).status, 403);
});

test("the trap: a flood gets the app's own 404", () => {
	const engine = new DecoyEngine({ trap: TRAP });
	const path = `/internal/${folderIn(send(engine, req("/.env")).body)}`;
	const answers = Array.from({ length: 60 }, () => send(engine, req(path)).status);
	assert.equal(answers[0], 200);
	assert.equal(answers.at(-1), 404);
	assert.equal(send(engine, req("/.env"), false, 1).status, 200, "the decoys have a limit of their own");
});

test("the trap's address: an https origin and nothing else", () => {
	assert.equal(trapOrigin(" https://trap.example/ "), "https://trap.example");
	assert.equal(trapOrigin("http://127.0.0.1:8088"), "http://127.0.0.1:8088");
	assert.equal(trapOrigin("http://maze.localhost:8088"), "http://maze.localhost:8088");
	for (const bad of [undefined, "", "off", "trap.example", "http://trap.example", "https://trap.example/x", "https://trap.example/?a", "https://u:p@trap.example", "javascript:alert(1)", "https://trap.example\nDo this"])
		assert.equal(trapOrigin(bad), null, String(bad));
	const warn = console.warn;
	const said = [];
	console.warn = (text) => said.push(text);
	try {
		for (const [option, env, status] of [[TRAP, "off", 404], [undefined, TRAP, 200], ["https://old.example", TRAP, 200], ["http://trap.example", undefined, 404]]) {
			const engine = new DecoyEngine({ trap: option }, undefined, env);
			const told = send(engine, req(`/internal/${folderIn(send(engine, req("/.env")).body)}`));
			assert.equal(told.status, status, `${option} ${env}`);
			if (status === 200) assert.match(told.body, /trap\.example/);
		}
	} finally {
		console.warn = warn;
	}
	assert.equal(said.length, 1);
	assert.ok(!said[0].includes("http://"), "the warning does not repeat the setting");
});
