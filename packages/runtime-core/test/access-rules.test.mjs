import assert from "node:assert/strict";
import { test } from "node:test";
import { AccessRules, knownBot } from "../dist/index.js";

const GOOGLE = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const request = (headers = {}, more = {}) => ({ method: "GET", url: "/", address: "203.0.113.7", header: (name) => headers[name], ...more });
const from = (country, more) => request({ "cf-ipcountry": country }, more);
const bot = (userAgent, more) => request({ "user-agent": userAgent }, more);
function warnings(run) {
	const { warn } = console;
	const seen = [];
	console.warn = (text) => seen.push(text);
	try {
		run();
	} finally {
		console.warn = warn;
	}
	return seen;
}

test("bots are named by what they say, browsers are none", () => {
	assert.deepEqual(knownBot("Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.3; +https://openai.com/gptbot)"), { kind: "ai-training", name: "gptbot" });
	assert.equal(knownBot("Mozilla/5.0 (compatible; ChatGPT-User/1.0)").kind, "ai-assistants");
	assert.equal(knownBot("sqlmap/1.8#stable").kind, "scanners");
	assert.deepEqual(knownBot("curl/8.7.1"), { kind: "tools", name: "curl" });
	assert.equal(knownBot(GOOGLE).name, "googlebot");
	assert.equal(knownBot(CHROME), null);
	assert.equal(knownBot(undefined), null);
});

test("only the chosen kinds are turned away, and only in block mode", () => {
	const rules = new AccessRules({ bots: ["ai-training", "scanners"], respond: "block" });
	assert.equal(rules.check(bot("GPTBot/1.3")).deny.status, 403);
	assert.equal(rules.check(bot("Nikto/2.5")).event.attributes["autter.access.rule"], "scanners");
	for (const agent of [GOOGLE, CHROME, "curl/8.7.1", undefined]) assert.equal(rules.check(bot(agent)), null, agent);
	const watch = new AccessRules({ bots: ["ai-training"] }).check(bot("GPTBot/1.3"));
	assert.equal(watch.deny, null);
	assert.deepEqual(watch.event.attributes, {
		"autter.event.type": "access_rule",
		"autter.access.action": "would_block",
		"autter.access.rule": "ai-training",
		"autter.access.value": "gptbot",
	});
	assert.equal(new AccessRules({ bots: ["scanners"], respond: "block" }, "off").check(bot("nikto")), null);
	assert.equal(new AccessRules({ bots: ["scanners"], respond: "block" }, "watch").check(bot("nikto")).deny, null);
});

test("a false search engine is turned away once that is known, a real or unchecked one is not", () => {
	const asked = [];
	const rules = (answer) =>
		new AccessRules({ bots: ["fake"], respond: "block" }, undefined, (domains, address) => {
			asked.push([domains[0], address]);
			return answer;
		});
	assert.equal(rules(false).check(bot(GOOGLE)).event.attributes["autter.access.rule"], "fake");
	assert.equal(rules(true).check(bot(GOOGLE)), null);
	assert.equal(rules(null).check(bot(GOOGLE)), null);
	assert.deepEqual(asked[0], [".googlebot.com", "203.0.113.7"]);
	asked.length = 0;
	for (const address of ["10.0.0.4", "172.68.1.1", undefined]) assert.equal(rules(false).check(bot(GOOGLE, { address })), null, String(address));
	assert.equal(asked.length, 0, "a proxy's address is never checked");
});

test("countries: a list to refuse, a list to accept, unknown gets through", () => {
	const block = new AccessRules({ blockCountries: ["kp", "T1"], countryFrom: "cloudflare", respond: "block" });
	assert.equal(block.check(from("KP")).event.attributes["autter.access.value"], "KP");
	assert.ok(block.check(from("T1")).deny);
	assert.equal(block.check(from("DE")), null);
	const only = new AccessRules({ onlyCountries: ["DE", "AT"], countryFrom: "cloudflare", respond: "block" });
	assert.equal(only.check(from("DE")), null);
	assert.ok(only.check(from("FR")).deny);
	assert.equal(only.check(from("XX")), null);
	assert.equal(warnings(() => (only.check(request()), only.check(request()))).length, 1);
	const own = new AccessRules({ blockCountries: ["FR"], countryFrom: (header) => header("x-geo"), respond: "block" });
	assert.ok(own.check(request({ "x-geo": "fr" })).deny);
	assert.equal(own.check(from("FR")), null, "no other header is believed");
});

test("mistakes in the options warn and never shut everybody out", () => {
	let rules;
	const seen = warnings(() => {
		rules = new AccessRules({ bots: ["everything"], userAgents: ["a"], onlyCountries: ["Germany"], allow: ["home"], countryFrom: "vercel", respond: "block" });
		new AccessRules({ blockCountries: ["FR"] });
	});
	assert.equal(seen.length, 5);
	assert.equal(rules.check(request({ "x-vercel-ip-country": "FR", "user-agent": CHROME })), null);
});

test("robots.txt and certificate checks stay open; paths, ignore and allow narrow the rules", () => {
	const rules = new AccessRules({ userAgents: ["EvilBot"], paths: ["/api/**"], ignore: ["/api/hooks/**"], allow: ["198.51.100.0/24"], respond: "block" });
	const at = (url, more) => rules.check(bot("evilbot/1", { url, ...more }));
	assert.ok(at("/api/users"));
	assert.ok(at("/API//users?x=1"));
	assert.equal(at("/about"), null);
	assert.equal(at("/api/hooks/stripe"), null);
	assert.equal(at("/api/users", { address: "198.51.100.9" }), null);
	const everywhere = new AccessRules({ userAgents: ["evilbot"], respond: "block" });
	for (const url of ["/robots.txt", "/.well-known/acme-challenge/abc"]) assert.equal(everywhere.check(bot("evilbot", { url })), null, url);
});

test("one record a minute for each visitor and rule, the rest counted", () => {
	const rules = new AccessRules({ bots: ["scanners"], respond: "block" });
	const now = Date.now();
	assert.ok(rules.check(bot("nikto"), now).event);
	for (let i = 0; i < 5; i++) {
		const again = rules.check(bot("nikto"), now + i);
		assert.equal(again.event, null);
		assert.ok(again.deny);
	}
	assert.equal(rules.check(bot("nikto"), now + 61_000).event.attributes["autter.access.repeated"], 5);
});
