import assert from "node:assert/strict";
import { test } from "node:test";
import { RateLimiter } from "../dist/index.js";

const T0 = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
const visit = (url = "/", address = "203.0.113.9", { headers = {}, method = "GET", peer } = {}) => ({
	method, url, address, peer, header: (name) => headers[name],
});
const count = (limiter, n, request, now = T0) => {
	let passed = 0;
	for (let i = 0; i < n; i++) if (!limiter.check(request, now)?.deny) passed++;
	return passed;
};
const quiet = (run) => {
	const warn = console.warn;
	const said = [];
	console.warn = (text) => said.push(text);
	try { run(); } finally { console.warn = warn; }
	return said;
};

test("each visitor has their own count, and gets it back within two minutes", () => {
	const limiter = new RateLimiter({ perMinute: 10, respond: "block" });
	assert.equal(count(limiter, 25, visit()), 10);
	assert.equal(count(limiter, 5, visit("/", "198.51.100.7")), 5);
	const { deny } = limiter.check(visit(), T0 + 45_000);
	assert.deepEqual([deny.status, deny.headers["retry-after"]], [429, "15"]);
	assert.equal(count(limiter, 25, visit(), T0 + 90_000), 5, "half of the last minute still counts");
	assert.equal(count(limiter, 25, visit(), T0 + 240_000), 10);
});

test("a burst across the minute's edge does not double the limit", () => {
	const limiter = new RateLimiter({ perMinute: 10, respond: "block" });
	assert.equal(count(limiter, 10, visit(), T0 + 59_000) + count(limiter, 10, visit(), T0 + 61_000), 11);
});

test("a path's limit is its own, and spelling it differently is no way around", () => {
	const limiter = new RateLimiter({ paths: { "/api/login": 3 }, respond: "block" });
	const spelled = ["/api/login", "/API/Login", "/api//login", "/api/login/", "/api/log%69n", "/api/login?x=1"];
	assert.equal(spelled.filter((url) => !limiter.check(visit(url), T0)).length, 3);
	assert.equal(count(limiter, 50, visit("/products")), 50);
});

test("a visitor's IPv6 network is one visitor", () => {
	const limiter = new RateLimiter({ perMinute: 2, respond: "block" });
	const passed = ["2001:db8:1:2::1", "2001:db8:1:2::2", "2001:db8:1:2:9::3", "2001:db8:1:3::1"].map((ip) => !limiter.check(visit("/", ip), T0));
	assert.deepEqual(passed, [true, true, false, true]);
});

test("trusted, private and ignored requests and preflights are never limited", () => {
	const limiter = new RateLimiter({ perMinute: 1, respond: "block", allow: ["203.0.113.0/24"], ignore: ["/assets/**"] });
	for (const request of [visit(), visit("/", "10.0.0.4"), visit("/assets/a.js", "198.51.100.7"), visit("/", "198.51.100.7", { method: "OPTIONS" })])
		assert.equal(count(limiter, 9, request), 9);
});

test("behind a proxy that hides its visitors nobody is limited, and it says so once", () => {
	const limiter = new RateLimiter({ perMinute: 1, respond: "block" });
	const said = quiet(() => {
		for (const ip of ["198.51.100.1", "10.0.0.4"])
			assert.equal(count(limiter, 5, visit("/", ip, { peer: ip, headers: { "x-forwarded-for": "203.0.113.9" } })), 5);
	});
	assert.equal(said.length, 1);
	assert.deepEqual(quiet(() => count(limiter, 5, visit("/", "127.0.0.1"))), [], "local development is not worth a warning");
});

test("watch mode turns nobody away and records a visitor once a minute; off does nothing", () => {
	const watch = new RateLimiter({ perMinute: 2 });
	const over = Array.from({ length: 6 }, () => watch.check(visit(), T0)).filter(Boolean);
	assert.deepEqual([over.length, over.filter((o) => o.deny).length, over.filter((o) => o.event).length], [4, 0, 1]);
	assert.equal(over[0].event.attributes["autter.rate_limit.action"], "would_limit");
	assert.equal(JSON.stringify(over[0].event).includes("203.0.113.9"), false);
	assert.equal(new RateLimiter({ perMinute: 1, respond: "block" }, "off").mode, "off");
	assert.equal(new RateLimiter({ perMinute: 1, respond: "block" }, "watch").mode, "watch");
});

test("a flood from many addresses stays small in memory and in records", () => {
	const limiter = new RateLimiter({ perMinute: 1, respond: "block" });
	let records = 0;
	for (let i = 0; i < 30_000; i++) {
		const request = visit("/", `198.${18 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}`);
		limiter.check(request, T0);
		if (limiter.check(request, T0)?.event) records++;
	}
	assert.equal(records, 30);
	assert.equal(limiter.counts.size, 20_000);
});

test("a limit that is no number is reported and skipped", () => {
	let limiter;
	const said = quiet(() => (limiter = new RateLimiter({ perMinute: 0, paths: { "/a": Number.NaN, "/b": 1 }, respond: "block" })));
	assert.equal(said.length, 2);
	assert.deepEqual([count(limiter, 5, visit("/a")), count(limiter, 5, visit("/b"))], [5, 1]);
});
