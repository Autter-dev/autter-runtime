import { test } from "node:test";
import assert from "node:assert/strict";
import { browserPayloadSchema, normalizeBrowserPayload } from "./normalize-browser.ts";
import { controlV1Of } from "./fingerprint-control.ts";

function contextOf(payload: unknown): Record<string, unknown> {
	const result = normalizeBrowserPayload(
		payload as Parameters<typeof normalizeBrowserPayload>[0],
	);
	return (result.occurrences[0]?.attributes?.context ?? {}) as Record<
		string,
		unknown
	>;
}

const baseEvent = {
	type: "exception" as const,
	timestamp: "2026-01-01T00:00:00.000Z",
	message: "boom",
};

test("masks sensitive-keyed context values before storage", () => {
	const stored = contextOf({
		version: 1,
		service: "web",
		environment: "prod",
		events: [
			{
				...baseEvent,
				context: {
					"user.email": "jane@example.com",
					authToken: "raw-token",
					card_number: "4111111111111111",
				},
			},
		],
	});
	assert.equal(stored["user.email"], "[redacted]");
	assert.equal(stored.authToken, "[redacted]");
	assert.equal(stored.card_number, "[redacted]");
});

test("scrubs email-shaped strings in ordinary values", () => {
	const stored = contextOf({
		version: 1,
		service: "web",
		environment: "prod",
		events: [{ ...baseEvent, context: { note: "mail a@b.io now" } }],
	});
	assert.equal(stored.note, "mail [redacted] now");
});

test("keeps non-sensitive context intact and drops nullish entries", () => {
	const stored = contextOf({
		version: 1,
		service: "web",
		environment: "prod",
		events: [
			{
				...baseEvent,
				context: { plan: "pro", seats: 5, empty: null, gone: undefined },
			},
		],
	});
	assert.deepEqual(stored, { plan: "pro", seats: 5 });
});

test("track_event rollups still work with scrubbed contexts", () => {
	const result = normalizeBrowserPayload({
		version: 1,
		service: "web",
		environment: "prod",
		events: [
			{
				type: "track_event",
				timestamp: "2026-01-01T00:00:00.000Z",
				message: "",
				name: "checkout_opened",
				context: { "user.email": "a@b.com" },
			},
		],
	});
	assert.equal(result.metricPoints[0]?.route, "event:checkout_opened");
});

test("CSP violations become error occurrences with action context", () => {
	const payload = browserPayloadSchema.parse({
		version: 1,
		service: "web",
		environment: "prod",
		events: [{
			type: "csp_violation",
			timestamp: "2026-01-01T00:00:00.000Z",
			message: "Content Security Policy blocked script-src-elem",
			context: { "autter.action": "click:send-email", cspDirective: "script-src-elem" },
		}],
	});
	const result = normalizeBrowserPayload(payload);
	assert.equal(result.occurrences[0]?.errorType, "CspViolation");
	assert.equal(result.occurrences[0]?.severity, "error");
	assert.equal((result.occurrences[0]?.attributes?.context as Record<string, unknown>)["autter.action"], "click:send-email");
});

function interactionOccurrence(
	name: string,
	interaction: string,
	control: string,
	route: string,
	extra: Record<string, unknown> = {},
	severity: string = "warning",
) {
	const result = normalizeBrowserPayload({
		version: 1, service: "web", environment: "prod", sessionId: "sess-1",
		events: [{
			type: "outcome", timestamp: "2026-01-01T00:00:00.000Z", severity, name,
			message: `Clicking ${control} did nothing`, route: "/orders/42",
			context: { "autter.interaction": interaction, "autter.control": control, "autter.control.route": route, "autter.control.clicks": 3, "autter.control.dead": 3, ...extra },
		}],
	} as unknown as Parameters<typeof normalizeBrowserPayload>[0]);
	return result;
}

test("interaction outcomes become DeadClick / RageClick / FormRejected warnings with control-v1", () => {
	const dead = interactionOccurrence("autter.interaction.dead_click", "dead_click", "click:main>form>button.2", "/orders/:id", { "autter.interaction.blocked": true });
	const o = dead.occurrences[0]!;
	assert.equal(o.errorType, "DeadClick");
	assert.equal(o.severity, "warning");
	assert.equal(o.message, "Clicking click:main>form>button.2 did nothing");
	assert.equal(o.sessionId, "sess-1");
	const ctx = o.attributes?.context as Record<string, unknown>;
	assert.equal(ctx["autter.interaction.blocked"], true);
	assert.equal(ctx["autter.control.clicks"], 3);
	assert.equal(controlV1Of(o)?.fingerprint, "c2909d332b3df78ff9402a6a3ba1b5da");
	// a warning is never a counted error
	assert.equal(dead.metricPoints.reduce((n, p) => n + p.errorCount, 0), 0);
	// even when a sender says error
	const loud = interactionOccurrence("autter.interaction.dead_click", "dead_click", "click:a", "/", {}, "error");
	assert.equal(loud.occurrences[0]!.severity, "warning");
	assert.equal(loud.metricPoints.length, 0);
});

test("dead and rage clicks on one control and route share a fingerprint; form_rejected and other routes differ", () => {
	const fp = (kind: string, control: string, route: string) =>
		controlV1Of(interactionOccurrence(`autter.interaction.${kind}`, kind, control, route).occurrences[0]!)!.fingerprint;
	const control = "click:main>form>button.2";
	assert.equal(fp("dead_click", control, "/orders/:id"), fp("rage_click", control, "/orders/:id"));
	assert.notEqual(fp("form_rejected", control, "/orders/:id"), fp("dead_click", control, "/orders/:id"));
	assert.notEqual(fp("dead_click", control, "/orders"), fp("dead_click", control, "/orders/:id"));
	assert.equal(interactionOccurrence("x", "rage_click", control, "/orders/:id").occurrences[0]!.errorType, "RageClick");
	assert.equal(interactionOccurrence("x", "form_rejected", control, "/orders/:id").occurrences[0]!.errorType, "FormRejected");
});

test("a malformed interaction context stays an ordinary outcome", () => {
	for (const [control, route] of [["Click:Save", "/a"], ["click:a b", "/a"], ["x".repeat(161), "/a"], ["click:a", "a"], ["click:a", "/" + "r".repeat(300)]] as const) {
		const o = interactionOccurrence("checkout", "dead_click", control, route).occurrences[0]!;
		assert.equal(o.errorType, "OutcomeFailure", `${control} ${route.length}`);
		assert.equal(o.severity, "warning");
		assert.match(o.message, /^checkout: /);
		assert.equal(controlV1Of(o), null);
	}
});

test("goal:<name> track events count on the route event:goal:<name>", () => {
	const result = normalizeBrowserPayload({
		version: 1, service: "web", environment: "prod",
		events: [{ type: "track_event", timestamp: "2026-01-01T00:00:00.000Z", name: "goal:signup_completed", message: "" }],
	} as unknown as Parameters<typeof normalizeBrowserPayload>[0]);
	assert.equal(result.occurrences.length, 0);
	assert.equal(result.metricPoints[0]?.route, "event:goal:signup_completed");
	assert.equal(result.metricPoints[0]?.requestCount, 1);
	assert.ok(browserPayloadSchema.safeParse({
		version: 1, service: "web", environment: "prod",
		events: [{ type: "track_event", timestamp: "2026-01-01T00:00:00.000Z", name: "goal:signup_completed" }],
	}).success);
});
