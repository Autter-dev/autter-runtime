import assert from "node:assert/strict";
import dns from "node:dns";
import { afterEach, test } from "node:test";
import { autterFetchAccessRules } from "../dist/index.js";

const real = { reverse: dns.promises.reverse, resolve4: dns.promises.resolve4 };
afterEach(() => Object.assign(dns.promises, real));

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** What a client that says it is Googlebot gets on its first and on a later request. */
async function visit(answers) {
	let lookups = 0;
	dns.promises.reverse = async () => (lookups++, answers.reverse());
	dns.promises.resolve4 = async () => answers.forward?.() ?? [];
	const app = autterFetchAccessRules(() => new Response("ok"), { bots: ["fake"], respond: "block", clientAddress: () => "203.0.113.9" });
	const ask = async () => (await app(new Request("http://app.test/", { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } }))).status;
	const first = await ask();
	await settle();
	return { statuses: [first, await ask(), await ask()], lookups };
}
const failing = (code) => () => {
	throw Object.assign(new Error(code), { code });
};

test("the real Googlebot is served", async () => {
	const seen = await visit({ reverse: () => ["crawl-203-0-113-9.googlebot.com"], forward: () => ["203.0.113.9"] });
	assert.deepEqual(seen, { statuses: [200, 200, 200], lookups: 1 });
});

test("a false one is turned away once its address is looked up", async () => {
	assert.deepEqual((await visit({ reverse: () => ["host.example.com"], forward: () => ["203.0.113.9"] })).statuses, [200, 403, 403]);
	assert.deepEqual((await visit({ reverse: failing("ENOTFOUND") })).statuses, [200, 403, 403]);
	// Anyone can give their address Google's name; Google's name does not lead back.
	assert.deepEqual((await visit({ reverse: () => ["crawl.googlebot.com"], forward: () => ["66.249.66.1"] })).statuses, [200, 403, 403]);
	assert.deepEqual((await visit({ reverse: () => ["googlebot.com.evil.example"], forward: () => ["203.0.113.9"] })).statuses, [200, 403, 403]);
});

test("DNS that does not answer turns nobody away", async () => {
	assert.deepEqual((await visit({ reverse: failing("ETIMEOUT") })).statuses, [200, 200, 200]);
	assert.deepEqual((await visit({ reverse: () => ["crawl.googlebot.com"], forward: failing("ESERVFAIL") })).statuses, [200, 200, 200]);
});
