// Behaviour steps and the synthetic mark through the browser relay
// (runtime-browser 1.12.0): steps ride `track_event`, so the relay forwards
// them like any usage event; `synthetic: true` is passed on, and set when the
// browser's own User-Agent carries an Autter walk or synthetic-check mark.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBrowserPayload, createBrowserRelayFetchHandler, createBrowserRelayHandler, sanitizeBrowserPayload } from "../dist/index.js";

const STEP = {
	type: "track_event",
	timestamp: "2026-12-01T10:00:00.000Z",
	message: "",
	name: "autter:step",
	context: { from: "/orders/:id", to: "/cart", control: "click:open-cart", dwell: "3-10s", actions: "2-3", viewport: "laptop", n: 1 },
};
const base = (extra = {}) => ({ version: 1, service: "web", environment: "production", sdk: "1.12.0", events: [STEP], ...extra });

test("a behaviour step is forwarded unchanged: name and every context field", () => {
	const out = sanitizeBrowserPayload(base());
	assert.equal(out.events[0].name, "autter:step");
	assert.deepEqual(out.events[0].context, STEP.context);
	assert.equal(out.synthetic, undefined);
});

test("synthetic: only `true` is forwarded; anything else is dropped, never a 400", () => {
	assert.equal(sanitizeBrowserPayload(base({ synthetic: true })).synthetic, true);
	for (const value of [false, "true", 1, {}, null]) {
		const checked = checkBrowserPayload(base({ synthetic: value }));
		assert.ok("payload" in checked, JSON.stringify(value));
		assert.equal(checked.payload.synthetic, undefined, JSON.stringify(value));
	}
});

test("the browser's User-Agent marks the payload synthetic for Autter's walk and synthetic checks only", () => {
	for (const agent of ["Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 AutterWalk/1.0", "AutterSyntheticCheck/2.3"]) {
		assert.equal(sanitizeBrowserPayload(base(), undefined, agent).synthetic, true, agent);
	}
	for (const agent of [undefined, null, "", "Mozilla/5.0 (Macintosh) Safari/605.1.15", "Autter/1.0", "AutterWalker"]) {
		assert.equal(sanitizeBrowserPayload(base(), undefined, agent).synthetic, undefined, String(agent));
	}
});

test("both relay handlers read the request's User-Agent and forward the mark", async () => {
	const originalFetch = globalThis.fetch;
	const forwarded = [];
	globalThis.fetch = async (_url, init) => {
		forwarded.push(JSON.parse(init.body));
		return new Response(null, { status: 202 });
	};
	try {
		const opts = { apiKey: "autter_rt_test", endpoint: "https://ingest.example.test", perIpRateLimit: false, compatCheck: false };
		const POST = createBrowserRelayFetchHandler(opts);
		const response = await POST(new Request("https://app.example.test/api/autter-runtime", {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 HeadlessChrome/131 AutterWalk/1.0" },
			body: JSON.stringify(base()),
		}));
		assert.equal(response.status, 202);

		const handler = createBrowserRelayHandler(opts);
		const status = await new Promise((resolve) => {
			handler(
				{ method: "POST", headers: { "user-agent": "AutterSyntheticCheck/1.0" }, socket: { remoteAddress: "203.0.113.5" }, body: base() },
				{ statusCode: 0, setHeader() {}, end() { resolve(this.statusCode); } },
			);
		});
		assert.equal(status, 202);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(forwarded.length, 2);
		for (const payload of forwarded) {
			assert.equal(payload.synthetic, true);
			assert.equal(payload.events[0].name, "autter:step");
			assert.ok(!JSON.stringify(payload).includes("Autter" + "Walk"), "the User-Agent itself is not forwarded");
			assert.ok(!JSON.stringify(payload).includes("SyntheticCheck"));
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("an older relay's behaviour, kept: an unknown envelope field is dropped, not refused", () => {
	// What a relay before 1.20.0 did with `synthetic`, and what this one does
	// with any other unknown field: the payload passes, the field does not.
	const checked = checkBrowserPayload(base({ synthetic: true, somethingNew: 1 }));
	assert.ok("payload" in checked);
	assert.equal(checked.payload.somethingNew, undefined);
	// The per-event mark (context) survives any relay, so an older relay still
	// lets the ingester see a synthetic payload.
	const marked = sanitizeBrowserPayload(base({ events: [{ ...STEP, context: { ...STEP.context, "autter.synthetic": true } }] }));
	assert.equal(marked.events[0].context["autter.synthetic"], true);
});
