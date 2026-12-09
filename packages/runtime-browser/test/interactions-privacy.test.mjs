import { test } from "node:test";
import assert from "node:assert/strict";
import { routeTemplate } from "../dist/index.js";
import { FakeElement, h, page } from "./fake-dom.mjs";

const SECRET = "Zq7-secret-Value-9931";
/** Attributes the detector may read: its own two, state, and an anchor's scheme and target. */
const ALLOWED = ["data-autter-action", "disabled", "aria-disabled", "type", "target", "download", "href"];

/** An element stuffed with secrets that records every attribute and text read. */
function stuffed(tag, extra = {}) {
	const el = new FakeElement(tag, {
		id: SECRET, class: SECRET, name: SECRET, value: SECRET, title: SECRET, placeholder: SECRET,
		"aria-label": SECRET, alt: SECRET, "data-user-email": `${SECRET}@example.test`, ...extra,
	});
	el.reads = [];
	const getAttribute = el.getAttribute.bind(el);
	el.getAttribute = (name) => {
		el.reads.push(name);
		return getAttribute(name);
	};
	for (const prop of ["id", "className", "classList", "value", "textContent", "innerText", "innerHTML", "outerHTML", "dataset", "attributes", "href", "name", "title"]) {
		Object.defineProperty(el, prop, { get() { el.reads.push("." + prop); return SECRET; } });
	}
	return el;
}

test("the control key and the events carry no text, id, class, href or other attribute", async (t) => {
	const p = await page(t);
	const button = stuffed("button", { type: "button" });
	const link = stuffed("a", { href: `https://app.example.test/account/${SECRET}?token=${SECRET}` });
	const role = stuffed("div", { role: "button" });
	const named = stuffed("button", { type: "button", "data-autter-action": "Open Billing" }); // invalid name: ignored
	const wrapper = stuffed("section");
	for (const el of [button, link, role, named]) wrapper.append(el);
	p.add(h("main", {}, wrapper));
	for (const el of [button, link, role, named]) p.click(el);
	p.tick(1500);
	const events = await p.outcomes();
	assert.deepEqual(events.map((event) => event.context["autter.control"]), [
		"click:main>section>button.1",
		"click:main>section>a.1",
		"click:main>section>div.1:role-button",
		"click:main>section>button.2",
	]);
	for (const event of events) {
		assert.match(event.context["autter.control"], /^[a-z0-9:>_.-]{1,160}$/);
		assert.match(event.message, /^Clicking click:(button|a|div) did nothing$/);
	}
	assert.ok(!JSON.stringify(events).includes(SECRET.toLowerCase()));
	assert.ok(!JSON.stringify(events).toLowerCase().includes("secret"));
	assert.ok(!JSON.stringify(events).includes("token"));
	for (const el of [button, link, role, named, wrapper]) {
		assert.deepEqual(el.reads.filter((name) => !ALLOWED.includes(name)), [], el.tagName);
	}
	// The href is read only on the anchor (for its scheme), never elsewhere.
	assert.ok(!button.reads.includes("href"));
});

test("an explicit data-autter-action is lowercased; deep trees keep 6 ancestors; long names are cut to 160", async (t) => {
	const p = await page(t);
	const explicit = h("button", { type: "button", "data-autter-action": "Checkout.Pay_Now-2" });
	let deep = h("button", { type: "button" });
	const leaf = deep;
	for (let i = 0; i < 10; i++) deep = h(i % 2 ? "div" : "section", {}, deep);
	let long = h("button", { type: "button" });
	const longLeaf = long;
	for (let i = 0; i < 6; i++) long = h("verylongelementname".repeat(3), {}, long);
	p.add(explicit);
	p.add(deep);
	p.add(long);
	for (const el of [explicit, leaf, longLeaf]) p.click(el);
	p.tick(1500);
	const [a, b, c] = (await p.outcomes()).map((event) => event.context["autter.control"]);
	assert.equal(a, "click:checkout.pay_now-2");
	assert.equal(b, "click:div>section>div>section>div>section>button.1");
	assert.equal(c.length, 160);
	assert.match(c, /^click:verylong/);
});

test("routeTemplate collapses id-like segments only", () => {
	const vectors = [
		["/orders/482913/items/9f3c2a1b4d5e6f70", "/orders/:id/items/:id"],
		["/users/123e4567-e89b-12d3-a456-426614174000/settings", "/users/:id/settings"],
		["/users/123E4567-E89B-12D3-A456-426614174000", "/users/:id"],
		["/t/a1b2c3d4e5f6g7h8i9j0", "/t/:id"],
		["/files/0123456789ABCDEFabcdef", "/files/:id"],
		["/collections/summer-sale-2026-collection", "/collections/:id"],
		["/docs/getting-started", "/docs/getting-started"],
		["/blog/2026-review", "/blog/2026-review"],
		["/products/the-quick-brown-fox-jumps-over", "/products/the-quick-brown-fox-jumps-over"],
		["/v2/api/abc123", "/v2/api/abc123"],
		["/commit/deadbeef", "/commit/deadbeef"],
		["/", "/"],
		["", ""],
	];
	for (const [path, expected] of vectors) assert.equal(routeTemplate(path), expected, path);
});

test("routeTemplate drops the query and hash, and collapses emails, encoded text, phone numbers and tokens", () => {
	const vectors = [
		["/orders/12?token=secret", "/orders/:id"],
		["/docs#section-2", "/docs"],
		["/a?x=1#/b/c", "/a"],
		["/users/jane.doe@example.test/settings", "/users/:id/settings"],
		["/users/jane.doe%40example.test", "/users/:id"],
		["/search/red%20shoes", "/search/:id"],
		["/u/%E5%B1%B1%E7%94%B0", "/u/:id"],
		["/call/+15550100", "/call/:id"],
		["/call/555-0100-2234", "/call/:id"],
		["/order-123456/edit", "/:id/edit"],
		["/t/eyJhbGciOiJIUzI1NiJ9", "/t/:id"],
		["/t/YWxhZGRpbjpvcGVuc2VzYW1l==", "/t/:id"],
		["/t/abc+def", "/t/:id"],
		["/~jane/files", "/:id/files"],
		["/invite/QwErTyUiOpAsDfGhJkLzX", "/invite/:id"],
		["/p/" + "a".repeat(81), "/p/:id"],
		// Still kept: ordinary words, slugs and short codes.
		["/products/the-quick-brown-fox-jumps-over", "/products/the-quick-brown-fox-jumps-over"],
		["/settings/billing", "/settings/billing"],
		["/blog/2026-review", "/blog/2026-review"],
		["/v1.2/docs", "/v1.2/docs"],
		["/SignUp", "/SignUp"],
	];
	for (const [path, expected] of vectors) assert.equal(routeTemplate(path), expected, path);
});
