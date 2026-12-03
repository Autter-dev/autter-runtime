import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeMutationObserver, h, page } from "./fake-dom.mjs";

/** The silent-failure keys of an event's context. */
const interaction = (event) =>
	Object.fromEntries(Object.entries(event.context).filter(([key]) => /^autter\.(interaction|control)/.test(key)));

test("a dead button is reported once, with exactly the interaction context", async (t) => {
	const p = await page(t);
	const save = h("button", { "data-autter-action": "Save-Settings", type: "button" });
	p.add(h("main", {}, h("section", {}, save)));
	p.click(save);
	p.tick(1499);
	assert.equal((await p.outcomes()).length, 0, "not before 1.5 s");
	p.tick(1);
	// A second dead click on the same control is counted, not reported again.
	p.click(save);
	p.tick(1500);
	const events = await p.outcomes();
	assert.equal(events.length, 1);
	const [event] = events;
	assert.equal(event.severity, "warning");
	assert.equal(event.errorType, "DeadClick");
	assert.equal(event.name, "autter.interaction.dead_click");
	assert.equal(event.message, "Clicking click:Save-Settings did nothing");
	assert.equal(event.route, "/orders/482913/items/9f3c2a1b4d5e6f708192a3b4c5d6e7f8");
	assert.equal(event.fingerprint, undefined);
	assert.deepEqual(interaction(event), {
		"autter.interaction": "dead_click",
		"autter.control": "click:save-settings",
		"autter.control.route": "/orders/:id/items/:id",
		"autter.control.clicks": 1,
		"autter.control.dead": 1,
	});
	// The click is still the last action, as before.
	assert.equal(event.context["autter.action"], "click:Save-Settings");
});

test("without data-autter-action the control is named by tag names and its index among same-tag siblings", async (t) => {
	const p = await page(t);
	const second = h("button", { type: "button" });
	p.add(h("main", {}, h("section", {}, h("div", {}, h("form", {}, h("button", { type: "button" }), h("input", {}), second)))));
	p.click(second);
	p.tick(1500);
	const [event] = await p.outcomes();
	assert.equal(event.context["autter.control"], "click:main>section>div>form>button.2");
	assert.equal(event.message, "Clicking click:button did nothing");
});

for (const [effect, cause] of [
	["a DOM change", () => FakeMutationObserver.mutate()],
	["a request", (p) => p.window.fetch("/api/save")],
	["a route change", (p) => p.window.history.pushState({}, "", "/next")],
	["a hash change", (p) => p.window.fire("hashchange")],
	["a focus change", (p) => { p.document.activeElement = h("input", {}); }],
	["a scroll", (p) => p.document.fire("scroll")],
	["the page unloading", (p) => p.window.fire("beforeunload")],
]) {
	test(`a button whose click causes ${effect} is not reported`, async (t) => {
		const p = await page(t);
		const button = h("button", { type: "button" });
		p.add(button);
		p.click(button);
		p.tick(200);
		await cause(p);
		p.tick(1500);
		assert.deepEqual(await p.outcomes(), []);
	});
}

test("controls meant to do nothing on the page are not watched", async (t) => {
	const p = await page(t);
	const skipped = [
		h("button", { type: "button", disabled: "" }),
		h("button", { type: "button", "aria-disabled": "true" }),
		h("a", { href: "/report.pdf", target: "_blank" }),
		h("a", { href: "/report.pdf", download: "" }),
		h("a", { href: "mailto:someone@example.test" }),
		h("a", { href: " tel:+15550100" }),
		h("a", { href: "javascript:void(0)" }),
		h("canvas", {}, h("button", { type: "button" })).children[0],
		h("video", {}, h("button", { type: "button" })).children[0],
		h("div", { contenteditable: "true" }, h("button", { type: "button" })).children[0],
		h("div", { "data-autter-ignore": "" }, h("div", {}, h("button", { type: "button" }))).children[0].children[0],
		// The effect could land where the observer cannot see it: inside a web
		// component, or in a canvas or player the control sits beside.
		h("my-toolbar", {}, h("button", { type: "button" })).children[0],
		h("div", {}, h("canvas", {}), h("div", {}, h("button", { type: "button" }))).children[1].children[0],
		h("section", {}, h("video", {}), h("button", { type: "button" })).children[1],
	];
	for (const el of skipped) p.add(el.parentElement && el.parentElement !== p.body ? topOf(el) : el);
	for (const el of skipped) p.click(el);
	const plain = p.add(h("button", { "data-autter-action": "plain", type: "button" }));
	p.click(plain, { ctrlKey: true });
	p.click(plain, { button: 1 });
	p.click(plain, { isTrusted: false });
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
	// The same control clicked normally is watched (the page itself works).
	p.click(plain);
	p.tick(1500);
	const events = await p.outcomes();
	assert.deepEqual(events.map((event) => event.context["autter.control"]), ["click:plain"]);
});

function topOf(el) {
	while (el.parentElement) el = el.parentElement;
	return el;
}

test("clicks while the page loads or in its first second are not watched", async (t) => {
	const p = await page(t, {}, { wait: 0 });
	const button = p.add(h("button", { type: "button" }));
	p.click(button);
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
	p.document.readyState = "loading";
	p.click(button);
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
	p.document.readyState = "interactive";
	p.click(button);
	p.tick(1500);
	assert.equal((await p.outcomes()).length, 1);
});

test("three dead clicks on one control within 2 s are a rage click", async (t) => {
	const p = await page(t);
	const pay = h("button", { type: "button" });
	p.add(h("div", {}, pay));
	p.click(pay);
	p.tick(300);
	p.click(pay);
	p.tick(300);
	p.click(pay);
	p.tick(1500);
	const events = await p.outcomes();
	assert.deepEqual(events.map((event) => [event.errorType, event.name]), [
		["DeadClick", "autter.interaction.dead_click"],
		["RageClick", "autter.interaction.rage_click"],
	]);
	const rage = events[1];
	assert.equal(rage.severity, "warning");
	assert.equal(rage.message, "Repeated clicks on click:button did nothing");
	assert.deepEqual(interaction(rage), {
		"autter.interaction": "rage_click",
		"autter.control": "click:div>button.1",
		"autter.control.route": "/orders/:id/items/:id",
		"autter.control.clicks": 3,
		"autter.control.dead": 3,
	});
	// Still once per control per page.
	for (let i = 0; i < 4; i++) {
		p.click(pay);
		p.tick(100);
	}
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
});

test("a click that had an effect resets the rage streak", async (t) => {
	const p = await page(t);
	const button = p.add(h("button", { type: "button" }));
	p.click(button); // 0 ms: dead
	p.tick(300);
	p.click(button); // 300 ms: dead
	p.tick(1700);
	p.click(button); // 2000 ms: works
	FakeMutationObserver.mutate();
	p.tick(100);
	p.click(button); // 2100 ms: dead
	p.tick(100);
	p.click(button); // 2200 ms: dead, but only the second since the working click
	p.tick(1500);
	assert.deepEqual((await p.outcomes()).map((event) => event.errorType), ["DeadClick"]);
});

test("a form the browser's validation blocks twice is reported", async (t) => {
	const p = await page(t);
	const email = h("input", { type: "email" });
	const name = h("input", {});
	const send = h("button", {});
	const form = h("form", {}, email, name, send);
	email.form = form;
	name.form = form;
	p.add(h("main", {}, form));
	// checkValidity() from app code, no submit attempt: ignored.
	p.invalid(email);
	// One attempt, two invalid fields: one rejection.
	p.click(send);
	p.invalid(email);
	p.invalid(name);
	p.tick(2000);
	assert.deepEqual(await p.outcomes(), [], "the submit control itself is not a dead click");
	p.click(send);
	p.invalid(email);
	const events = await p.outcomes();
	assert.equal(events.length, 1);
	const [event] = events;
	assert.equal(event.errorType, "FormRejected");
	assert.equal(event.name, "autter.interaction.form_rejected");
	assert.equal(event.severity, "warning");
	assert.equal(event.message, "submit:form was rejected 2 times");
	assert.deepEqual(interaction(event), {
		"autter.interaction": "form_rejected",
		"autter.control": "submit:main>form.1",
		"autter.control.route": "/orders/:id/items/:id",
		"autter.control.clicks": 2,
		"autter.control.dead": 2,
	});
});

test("a form answered 422 twice is reported; a click and its submit are one attempt", async (t) => {
	const p = await page(t);
	const send = h("button", { type: "submit" });
	const form = h("form", { "data-autter-action": "signup" }, h("input", {}), send);
	p.add(form);
	p.respond(422, 422);
	p.click(send);
	p.submit(form);
	await p.window.fetch("/api/signup");
	p.tick(2000);
	p.submit(form); // Enter in a field: no click
	await p.window.fetch("/api/signup");
	const [event] = await p.outcomes();
	assert.equal(event.message, "submit:signup was rejected 2 times");
	assert.deepEqual(interaction(event), {
		"autter.interaction": "form_rejected",
		"autter.control": "submit:signup",
		"autter.control.route": "/orders/:id/items/:id",
		"autter.control.clicks": 2,
		"autter.control.dead": 2,
	});
});

test("a successful submit (2xx or a route change) resets the count; other statuses and late answers do not count", async (t) => {
	const p = await page(t);
	const form = p.add(h("form", {}, h("input", {}), h("button", {})));
	const attempt = async (status) => {
		p.respond(status);
		p.submit(form);
		await p.window.fetch("/api/save");
	};
	await attempt(422);
	await attempt(200);
	await attempt(409);
	assert.deepEqual(await p.outcomes(), []);
	p.submit(form);
	p.window.history.pushState({}, "", "/saved");
	await attempt(400);
	await attempt(500);
	await attempt(404);
	p.submit(form);
	p.tick(5001);
	p.respond(422);
	await p.window.fetch("/api/save");
	assert.deepEqual(await p.outcomes(), []);
	await attempt(422);
	const [event] = await p.outcomes();
	assert.equal(event.context["autter.control.dead"], 2);
	assert.equal(event.context["autter.control.clicks"], 9);
});

test("noise is marked: offline, or after a request failed on this page", async (t) => {
	const offline = await page(t, {}, { online: false });
	const button = offline.add(h("button", { type: "button" }));
	offline.click(button);
	offline.tick(1500);
	const [event] = await offline.outcomes();
	assert.equal(event.context["autter.interaction.blocked"], true);
});

test("noise is marked after a NetworkError request failure", async (t) => {
	const p = await page(t);
	p.respond("fail");
	await p.window.fetch("/api/save").catch(() => {});
	const button = p.add(h("button", { type: "button" }));
	p.click(button);
	p.tick(1500);
	const [event] = await p.outcomes();
	assert.equal(event.context["autter.interaction.blocked"], true);
});

test("at most 20 interaction events per page, and errors still go out", async (t) => {
	const p = await page(t);
	for (let i = 0; i < 25; i++) p.click(p.add(h("button", { "data-autter-action": `b${i}`, type: "button" })));
	p.tick(1500);
	p.sdk.captureException(new Error("still reported"));
	const events = await p.events();
	assert.equal(events.filter((event) => event.type === "outcome").length, 20);
	assert.deepEqual(events.filter((event) => event.type === "exception").map((event) => event.message), ["still reported"]);
});

for (const options of [{ captureInteractions: false }, { captureActions: false }]) {
	test(`${JSON.stringify(options)} sends nothing and listens for nothing extra`, async (t) => {
		const p = await page(t, options);
		const button = p.add(h("button", { type: "button" }));
		const form = p.add(h("form", {}, h("button", {})));
		p.click(button);
		p.tick(1500);
		for (let i = 0; i < 2; i++) {
			p.respond(422);
			p.submit(form);
			await p.window.fetch("/api/save");
		}
		assert.deepEqual(await p.outcomes(), []);
		assert.ok(!p.document.listeners.has("invalid"));
		assert.equal(FakeMutationObserver.all.length, 0);
	});
}

test("without MutationObserver the feature is off", async (t) => {
	const p = await page(t, {}, { observer: null });
	const button = p.add(h("button", { type: "button" }));
	p.click(button);
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
	assert.ok(!p.document.listeners.has("invalid"));
});

test("the observer is created on the first watched click and disconnected when no click is watched", async (t) => {
	const p = await page(t);
	assert.equal(FakeMutationObserver.all.length, 0);
	const button = p.add(h("button", { type: "button" }));
	p.click(button);
	assert.equal(FakeMutationObserver.all.length, 1);
	assert.equal(FakeMutationObserver.all[0].observing, true);
	assert.equal(p.window.listeners.get("beforeunload").length, 1);
	p.tick(1500);
	assert.equal(FakeMutationObserver.all[0].observing, false);
	assert.equal(p.window.listeners.get("beforeunload").length, 0);
	p.click(button);
	FakeMutationObserver.mutate();
	assert.equal(FakeMutationObserver.all.length, 1);
	assert.equal(FakeMutationObserver.all[0].observing, false);
});

test("without the request hooks dead clicks are not reported (a request would look like nothing)", async (t) => {
	const p = await page(t, { captureNetworkFailures: false });
	const button = p.add(h("button", { type: "button" }));
	p.click(button);
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
});

for (const [what, Observer] of [
	["its constructor", class { constructor() { throw new Error("no observer"); } }],
	["observe()", class { observe() { throw new Error("no observe"); } disconnect() { throw new Error("no disconnect"); } }],
]) {
	test(`never throws into the page when MutationObserver ${what} throws`, async (t) => {
		const p = await page(t, {}, { observer: Observer });
		const button = p.add(h("button", { type: "button" }));
		assert.doesNotThrow(() => {
			p.click(button);
			p.document.fire("scroll");
			p.tick(1500);
			p.click(button);
			p.window.fire("hashchange");
		});
		await p.window.fetch("/api/save");
		// Nothing reported, not even the SDK's own failure.
		assert.deepEqual(await p.events(), []);
	});
}

test("a click from inside a shadow tree is not watched", async (t) => {
	const p = await page(t);
	const host = p.add(h("button", { type: "button" }));
	p.click(host, { composedPath: () => [{}, host] });
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
});

test("a copy to the clipboard or an in-memory download counts as an effect", async (t) => {
	const p = await page(t);
	const copy = p.add(h("button", { "data-autter-action": "copy-link", type: "button" }));
	const original = URL.createObjectURL;
	t.after(() => { URL.createObjectURL = original; });
	p.click(copy);
	try { URL.createObjectURL(new Blob(["x"])); } catch { /* the tap ran first */ }
	p.tick(1500);
	assert.deepEqual(await p.outcomes(), []);
});
