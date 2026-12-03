import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTROL_V1, controlFingerprint, controlV1Of, interactionSignalOf } from "./fingerprint-control.js";
import { occurrenceIdentity } from "./fingerprint-v3.js";
import type { RuntimeOccurrenceInput } from "./types.js";

// Fixed vectors: control-v1 = sha256("control-v1" \0 group \0 route \0 control).hex()[:32].
// The platform mirrors them; changing one regroups every interaction issue.
const VECTORS: Array<{ group: "click" | "submit"; route: string; control: string; fingerprint: string }> = [
	{ group: "click", route: "/orders/:id", control: "click:main>form>button.2", fingerprint: "c2909d332b3df78ff9402a6a3ba1b5da" },
	{ group: "submit", route: "/orders/:id", control: "click:main>form>button.2", fingerprint: "bec869ea714cc7374cb7c37b289071be" },
	{ group: "click", route: "/settings", control: "click:save-settings", fingerprint: "36adbd2da1ee5dbfa74d79b82ad9092a" },
	{ group: "submit", route: "/signup", control: "submit:main>form.0", fingerprint: "c8fd298e38b4185e8f40deb7c9266486" },
];

test("control-v1 fixed vectors", () => {
	for (const v of VECTORS) assert.equal(controlFingerprint(v), v.fingerprint, `${v.group} ${v.route} ${v.control}`);
});

function occurrence(context: Record<string, unknown>, errorType = "DeadClick"): RuntimeOccurrenceInput {
	return {
		source: "browser", severity: "warning", service: "web", environment: "prod", release: null,
		errorType, message: "Clicking click:save-settings did nothing", stack: null, route: "/settings",
		method: null, statusCode: null, traceId: null, sessionId: "s1", attributes: { context }, occurredAt: new Date(0),
	};
}

test("control-v1 candidate comes right after manual-v1 and before frames-v3, legacy kept", () => {
	const o = occurrence({ "autter.interaction": "dead_click", "autter.control": "click:save-settings", "autter.control.route": "/settings" });
	const id = occurrenceIdentity(o, []);
	assert.deepEqual(id.candidates.map((c) => c.scheme), [CONTROL_V1, "frames-v3", "message-v1"]);
	assert.equal(id.candidates[0]!.fingerprint, "36adbd2da1ee5dbfa74d79b82ad9092a");
	assert.equal(id.legacy.scheme, "message-v1");
	const manual = occurrenceIdentity({ ...o, fingerprintOverride: ["mine"] }, []);
	assert.deepEqual(manual.candidates.slice(0, 2).map((c) => c.scheme), ["manual-v1", CONTROL_V1]);
});

test("no control-v1 for a server error, a generic type or a malformed context", () => {
	const ok = { "autter.interaction": "dead_click", "autter.control": "click:save-settings", "autter.control.route": "/settings" };
	assert.equal(controlV1Of({ ...occurrence(ok), source: "server" }), null);
	assert.equal(controlV1Of(occurrence(ok, "OutcomeFailure")), null);
	assert.equal(controlV1Of(occurrence({ ...ok, "autter.control": "Click:Save" })), null);
	assert.equal(interactionSignalOf({ ...ok, "autter.control.route": "settings" }), null);
	assert.equal(interactionSignalOf({ ...ok, "autter.control.route": "/" + "a".repeat(300) }), null);
	assert.equal(interactionSignalOf({ ...ok, "autter.interaction": "toString" }), null);
});
