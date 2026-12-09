import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeStorage, h, page } from "./fake-dom.mjs";

// Behaviour steps: one `autter:step` track_event per route change and one
// when the page hides or unloads. The fake page starts at
// /orders/482913/items/9f3c…, 1 s before the test's first line.

const STEPS = { captureBehavior: true };
const KEYS = ["actions", "control", "dwell", "from", "n", "to", "viewport"];

test("an SPA navigation: the entry step, then one step per route change with the last control, dwell and actions as ranges", async (t) => {
	const p = await page(t, STEPS);
	p.sdk.setUser("user-42");
	p.sdk.setContext({ plan: "pro" });
	const cart = p.add(h("button", { type: "button", "data-autter-action": "Open-Cart" }));
	const other = p.add(h("button", { type: "button" }));
	p.click(other);
	p.click(cart);
	p.tick(4000);
	p.go("/cart?coupon=SECRET#frag");
	// Same path again (query or state only): not a route change.
	p.window.history.replaceState({}, "", "/cart?coupon=OTHER");
	p.tick(500);
	p.go("/orders/77");
	const events = (await p.events()).filter((event) => event.name === "autter:step");
	assert.equal(events.length, 3);
	for (const event of events) {
		assert.equal(event.type, "track_event");
		assert.equal(event.message, "");
		assert.equal(event.route, undefined, "no raw route");
		assert.deepEqual(Object.keys(event.context).sort(), KEYS, "no user id, app context or client details");
	}
	assert.deepEqual(events.map((event) => event.context), [
		{ from: "", to: "/orders/:id/items/:id", control: "", dwell: "", actions: "0", viewport: "laptop", n: 0 },
		{ from: "/orders/:id/items/:id", to: "/cart", control: "click:open-cart", dwell: "3-10s", actions: "2-3", viewport: "laptop", n: 1 },
		{ from: "/cart", to: "/orders/:id", control: "", dwell: "<1s", actions: "0", viewport: "laptop", n: 2 },
	]);
});

test("steps are on by default", async (t) => {
	const p = await page(t, { captureBehavior: undefined });
	assert.equal((await p.steps()).length, 1);
});

test("captureBehavior: false sends no step and keeps no step state", async (t) => {
	const p = await page(t, { captureBehavior: false });
	p.go("/next");
	p.hide();
	assert.deepEqual(await p.steps(), []);
	assert.equal(p.storage.getItem("autter_steps"), null);
});

test("dwell and actions ranges, and the viewport class from the width only", async (t) => {
	const dwell = [[0, "<1s"], [999, "<1s"], [1000, "1-3s"], [2999, "1-3s"], [3000, "3-10s"], [10000, "10-30s"], [30000, "30-120s"], [119999, "30-120s"], [120000, ">120s"], [3600000, ">120s"]];
	const p = await page(t, STEPS, { wait: 0 });
	await p.steps();
	for (const [ms, label] of dwell) {
		p.tick(ms);
		p.go(`/d${ms}`);
		assert.equal((await p.steps())[0].dwell, label, `${ms} ms`);
	}
	const button = p.add(h("button", { type: "button" }));
	for (const [clicks, label] of [[0, "0"], [1, "1"], [2, "2-3"], [3, "2-3"], [4, "4-7"], [7, "4-7"], [8, "8+"], [30, "8+"]]) {
		for (let i = 0; i < clicks; i++) p.click(button);
		p.go(`/a${clicks}`);
		assert.equal((await p.steps())[0].actions, label, `${clicks} clicks`);
	}
	for (const [width, label] of [[375, "phone"], [599, "phone"], [600, "tablet"], [1023, "tablet"], [1024, "laptop"], [1439, "laptop"], [1440, "desktop"], [2560, "desktop"]]) {
		p.window.innerWidth = width;
		p.go(`/w${width}`);
		assert.equal((await p.steps())[0].viewport, label, `${width}px`);
	}
});

test("a submit counts as a control used; untrusted clicks do not", async (t) => {
	const p = await page(t, STEPS);
	const form = p.add(h("form", { "data-autter-action": "checkout" }, h("input", {})));
	const button = p.add(h("button", { type: "button" }));
	p.click(button, { isTrusted: false });
	p.submit(form);
	p.go("/done");
	const [, step] = await p.steps();
	assert.equal(step.control, "submit:checkout");
	assert.equal(step.actions, "1");
});

test("without captureActions the step has no control and no actions", async (t) => {
	const p = await page(t, { ...STEPS, captureActions: false });
	p.click(p.add(h("button", { type: "button", "data-autter-action": "save" })));
	p.go("/next");
	const [, step] = await p.steps();
	assert.equal(step.control, "");
	assert.equal(step.actions, "0");
});

test("hide and unload: one exit step with an empty `to`; time while hidden is left out of the next dwell", async (t) => {
	const p = await page(t, STEPS, { path: "/settings" });
	p.tick(2000);
	p.hide();
	// pagehide after the page was hidden: no second exit step.
	p.unload();
	p.tick(60000);
	p.show();
	p.tick(1500);
	p.go("/billing");
	p.tick(40000);
	p.unload();
	assert.deepEqual(await p.steps(), [
		{ from: "", to: "/settings", control: "", dwell: "", actions: "0", viewport: "laptop", n: 0 },
		{ from: "/settings", to: "", control: "", dwell: "3-10s", actions: "0", viewport: "laptop", n: 1 },
		{ from: "/settings", to: "/billing", control: "", dwell: "1-3s", actions: "0", viewport: "laptop", n: 2 },
		{ from: "/billing", to: "", control: "", dwell: "30-120s", actions: "0", viewport: "laptop", n: 3 },
	]);
});

test("a full page load in the same tab: the step count goes on and the new page starts with an entry step", async (t) => {
	const storage = new FakeStorage();
	const first = await page(t, STEPS, { path: "/", storage });
	first.go("/pricing");
	first.unload();
	assert.deepEqual((await first.steps()).map((step) => [step.n, step.from, step.to]), [[0, "", "/"], [1, "/", "/pricing"], [2, "/pricing", ""]]);
	const second = await page(t, STEPS, { path: "/signup", storage });
	assert.deepEqual((await second.steps()).map((step) => [step.n, step.from, step.to]), [[3, "", "/signup"]]);
	assert.equal(storage.getItem("autter_steps"), "1:4");
});

test("nothing leaks: no text, values, query, hash, ids, emails or tokens from the path or the page", async (t) => {
	const secret = "Zq7SecretValue";
	const p = await page(t, STEPS, { path: `/users/jane.doe@example.test/orders/482913/${secret}9931AbCdEf` });
	const button = p.add(h("button", { type: "button", id: secret, class: secret, value: secret, title: secret, "aria-label": secret }));
	p.click(button);
	p.go(`/search/red%20shoes/${secret}x123456?q=${secret}&email=jane@example.test#token=${secret}`);
	p.go("/call/+15550100/back");
	p.go("/t/eyJhbGciOiJIUzI1NiJ9==/x");
	p.go("/~jane/files");
	p.unload();
	const steps = await p.steps();
	const json = JSON.stringify(steps);
	for (const leak of [secret, secret.toLowerCase(), "jane", "example", "482913", "shoes", "5550100", "eyJ", "SECRET", "token", "?", "#"]) {
		assert.ok(!json.includes(leak), `${leak} in ${json}`);
	}
	assert.deepEqual(steps.map((step) => step.to), ["/users/:id/orders/:id/:id", "/search/:id/:id", "/call/:id/back", "/t/:id/x", "/:id/files", ""]);
	assert.equal(steps[1].control, "click:button.1");
});

test("sampling is decided once per session and kept with the step count", async (t) => {
	t.mock.method(Math, "random", () => 0.7);
	const out = new FakeStorage();
	const a = await page(t, { ...STEPS, behaviorSampleRate: 0.5 }, { storage: out });
	a.go("/next");
	assert.deepEqual(await a.steps(), []);
	assert.equal(out.getItem("autter_steps"), "0:0");
	// Same session, another page load with a higher rate: still out.
	const b = await page(t, { ...STEPS, behaviorSampleRate: 1 }, { storage: out });
	assert.deepEqual(await b.steps(), []);
	// A session already in stays in, whatever the rate now.
	const inside = new FakeStorage();
	inside.setItem("autter_steps", "1:5");
	const c = await page(t, { ...STEPS, behaviorSampleRate: 0 }, { storage: inside });
	assert.deepEqual((await c.steps()).map((step) => step.n), [5]);
	const zero = await page(t, { ...STEPS, behaviorSampleRate: 0 });
	assert.deepEqual(await zero.steps(), []);
});

test("steps use the usage budget: at most 200 usage events per page load, and errors still go out", async (t) => {
	const p = await page(t, STEPS);
	const warnings = t.mock.method(console, "warn", () => {});
	for (let i = 0; i < 250; i++) p.go(`/p${i % 2}`);
	p.sdk.captureException(new Error("still reported"));
	const events = await p.events();
	assert.equal(events.filter((event) => event.name === "autter:step").length, 200);
	assert.equal(events.filter((event) => event.type === "exception").length, 1);
	assert.equal(warnings.mock.callCount(), 1);
});

test("trackEvent refuses names starting autter: (one warning); other names and goals still go", async (t) => {
	const p = await page(t);
	const warnings = t.mock.method(console, "warn", () => {});
	p.sdk.trackEvent("autter:step", { from: "/x" });
	p.sdk.trackEvent("AUTTER:synthetic");
	p.sdk.trackEvent("autter:anything");
	p.sdk.trackEvent("checkout_opened");
	p.sdk.trackGoal("signup");
	assert.deepEqual((await p.events()).map((event) => event.name), ["checkout_opened", "goal:signup"]);
	assert.equal(warnings.mock.callCount(), 1);
	assert.match(warnings.mock.calls[0].arguments[0], /names starting "autter:" are reserved/);
});

test("consent required: usage events are held, errors are not; grantConsent sends what was held", async (t) => {
	const storage = new FakeStorage();
	const p = await page(t, { ...STEPS, consent: "required" }, { storage });
	p.sdk.trackGoal("signup");
	p.sdk.trackEvent("opened");
	p.go("/next");
	p.sdk.captureException(new Error("boom"));
	assert.deepEqual((await p.events()).map((event) => event.type), ["exception"]);
	p.sdk.grantConsent();
	p.tick(5000);
	const sent = await p.events();
	assert.deepEqual(sent.map((event) => event.name), ["autter:step", "goal:signup", "opened", "autter:step"]);
	assert.equal(storage.getItem("autter_consent"), "1");
	p.sdk.trackEvent("after");
	assert.deepEqual((await p.events()).map((event) => event.name), ["after"]);
	// The grant is kept for the tab's session: the next page load sends at once.
	const next = await page(t, { ...STEPS, consent: "required" }, { path: "/again", storage });
	next.sdk.trackEvent("again");
	assert.deepEqual((await next.events()).map((event) => event.name), ["autter:step", "again"]);
});

test("consent required: held events are dropped when the page unloads before consent, never sent", async (t) => {
	const p = await page(t, { ...STEPS, consent: "required" });
	p.sdk.trackGoal("signup");
	p.go("/next");
	p.unload();
	p.hide();
	assert.deepEqual(await p.events(), []);
});

test("consent required: the session start waits for consent too, and is dropped if the page unloads first", async (t) => {
	const p = await page(t, { consent: "required", sessionTracking: true });
	p.sdk.captureException(new Error("boom"));
	p.tick(5000);
	assert.deepEqual((await p.events()).map((event) => event.type), ["exception"]);
	p.sdk.grantConsent();
	p.tick(5000);
	assert.deepEqual((await p.events()).map((event) => event.type), ["session_start"]);

	const unloaded = await page(t, { consent: "required", sessionTracking: true });
	unloaded.unload();
	unloaded.hide();
	assert.deepEqual(await unloaded.events(), []);

	const revoked = await page(t, { consent: "required", sessionTracking: true });
	revoked.sdk.revokeConsent();
	revoked.sdk.grantConsent();
	revoked.tick(5000);
	assert.deepEqual(await revoked.events(), [], "revoking dropped it; a later grant does not bring it back");
});

test("revokeConsent drops what is held and stops collecting; the grant is forgotten", async (t) => {
	const storage = new FakeStorage();
	const p = await page(t, { ...STEPS, consent: "required" }, { storage });
	p.sdk.trackGoal("held");
	p.sdk.grantConsent();
	p.sdk.trackEvent("queued");
	p.sdk.revokeConsent();
	p.sdk.trackEvent("after");
	p.go("/next");
	p.sdk.captureMessage("still sent", "warning");
	p.tick(5000);
	assert.deepEqual((await p.events()).map((event) => event.name ?? event.type), ["message"]);
	assert.equal(storage.getItem("autter_consent"), null);
	// Revoked usage events do not use up the budget.
	p.sdk.grantConsent();
	for (let i = 0; i < 200; i++) p.sdk.trackEvent("e");
	assert.equal((await p.events()).filter((event) => event.name === "e").length, 200);
});

test("revokeConsent with the default consent stops usage events too, queued ones included", async (t) => {
	const p = await page(t, STEPS);
	assert.equal((await p.steps()).length, 1);
	p.go("/queued");
	p.sdk.revokeConsent();
	p.sdk.trackEvent("x");
	p.go("/next");
	p.hide();
	assert.deepEqual(await p.events(), []);
});

for (const [what, env] of [
	["navigator.webdriver", { webdriver: true }],
	["an AutterWalk user agent", { userAgent: "Mozilla/5.0 Chrome/131.0 AutterWalk/1.0" }],
	["an AutterSyntheticCheck user agent", { userAgent: "AutterSyntheticCheck/2.3 (+https://autter.dev)" }],
]) {
	test(`${what} marks the payload and every event synthetic, and sends nothing else about the browser`, async (t) => {
		const p = await page(t, STEPS, env);
		p.sdk.captureException(new Error("boom"));
		p.sdk.trackGoal("signup");
		const payloads = await p.payloads();
		assert.ok(payloads.length > 0);
		for (const payload of payloads) {
			assert.equal(payload.synthetic, true);
			assert.deepEqual(Object.keys(payload).sort(), ["environment", "events", "sdk", "service", "sessionId", "synthetic", "version"]);
			for (const event of payload.events) assert.equal(event.context["autter.synthetic"], true, event.name ?? event.type);
		}
		assert.ok(!JSON.stringify(payloads).includes("AutterWalk"));
		assert.ok(!JSON.stringify(payloads).includes("AutterSyntheticCheck"));
	});
}

test("a real browser is not marked synthetic", async (t) => {
	const p = await page(t, STEPS, { userAgent: "Mozilla/5.0 (Macintosh) Chrome/131.0.0.0 Safari/537.36", webdriver: false });
	p.sdk.captureException(new Error("boom"));
	for (const payload of await p.payloads()) {
		assert.equal(payload.synthetic, undefined);
		for (const event of payload.events) assert.equal(event.context?.["autter.synthetic"], undefined);
	}
});
