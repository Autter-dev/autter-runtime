import { test } from "node:test";
import assert from "node:assert/strict";
import * as main from "../dist/index.js";
import { page } from "./fake-dom.mjs";

test("trackGoal and routeTemplate are exported from the main entry", () => {
	assert.equal(typeof main.trackGoal, "function");
	assert.equal(typeof main.routeTemplate, "function");
});

test("trackGoal sends a track_event named goal:<name>, with its props", async (t) => {
	const p = await page(t);
	p.sdk.trackGoal("checkout.paid", { items: 3, plan: "pro" });
	p.sdk.trackGoal("Signup_Completed-v2");
	const events = await p.events();
	assert.deepEqual(events.map((event) => [event.type, event.name]), [
		["track_event", "goal:checkout.paid"],
		["track_event", "goal:Signup_Completed-v2"],
	]);
	assert.equal(events[0].context.items, 3);
	assert.equal(events[0].context.plan, "pro");
	assert.equal(events[0].message, "");
	// A usage signal, like trackEvent: no client details or last action.
	assert.equal(events[1].context, undefined);
});

test("trackGoal ignores a bad name, warns once, and never throws", async (t) => {
	const p = await page(t);
	const warnings = [];
	const originalWarn = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	try {
		for (const name of ["has space", "", "x".repeat(81), "emoji😀", "goal/with/slash", "a@b.test", 42, undefined, null, Symbol("s"), { toString() { throw new Error("no"); } }]) {
			assert.doesNotThrow(() => p.sdk.trackGoal(name));
		}
		p.sdk.trackGoal("x".repeat(80));
	} finally {
		console.warn = originalWarn;
	}
	const events = await p.events();
	assert.deepEqual(events.map((event) => event.name), ["goal:" + "x".repeat(80)]);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /^\[autter-runtime\] trackGoal\(\) needs a name/);
});
