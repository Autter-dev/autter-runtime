// consent, captureBehavior and behaviorSampleRate reach the browser tracker
// through the client entry, and grantConsent / revokeConsent are the browser
// package's own functions. One tracker start per process (first call wins).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as browser from "@autter/runtime-browser";
import * as client from "../dist/client.js";
import { installFakeBrowser } from "./fake-browser.mjs";

test("the client entry exports the browser package's grantConsent and revokeConsent", () => {
	assert.equal(client.grantConsent, browser.grantConsent);
	assert.equal(client.revokeConsent, browser.revokeConsent);
	for (const file of ["client.d.ts", "client.d.cts"]) {
		const types = readFileSync(new URL(`../dist/${file}`, import.meta.url), "utf8");
		assert.match(types, /grantConsent/);
		assert.match(types, /revokeConsent/);
		assert.match(types, /AutterNextBrowserOptions extends AutterBrowserOptions/);
	}
	// The three options are typed by the browser package, which the client options extend.
	const options = readFileSync(new URL("../../runtime-browser/dist/index.d.ts", import.meta.url), "utf8");
	for (const option of ["captureBehavior", "behaviorSampleRate", "consent"]) assert.match(options, new RegExp(`${option}\\?:`));
});

test("consent: \"required\" passed to the client's initAutterBrowser holds usage events until grantConsent()", async () => {
	const sent = [];
	installFakeBrowser();
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: { sendBeacon(_url, body) { sent.push(body); return true; } } });
	try {
		client.initAutterBrowser({
			endpoint: "/api/autter-runtime",
			service: "web",
			sessionTracking: false,
			captureTimings: false,
			captureBehavior: false,
			behaviorSampleRate: 0,
			consent: "required",
		});
		client.trackEvent("signup_clicked");
		client.flush();
		assert.equal(sent.length, 0, "nothing is sent before consent");
		client.grantConsent();
		client.flush();
		assert.equal(sent.length, 1, "the held event is sent after grantConsent()");
		const payload = JSON.parse(await sent[0].text());
		assert.ok(JSON.stringify(payload).includes("signup_clicked"));
		client.revokeConsent();
		client.trackEvent("after_revoke");
		client.flush();
		assert.equal(sent.length, 1, "nothing more is collected after revokeConsent()");
	} finally {
		delete globalThis.window;
	}
});
