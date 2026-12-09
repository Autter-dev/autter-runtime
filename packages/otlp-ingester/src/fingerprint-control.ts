import { createHash } from "node:crypto";
import type { RuntimeOccurrenceInput } from "./types.js";

/**
 * Silent-failure signals from the browser SDK (runtime-browser ≥ the version
 * in the `browser-interactions` compat entry) arrive as the existing
 * `outcome` event type, with the interaction named in the event context:
 *
 *   context["autter.interaction"]        dead_click | rage_click | form_rejected
 *   context["autter.control"]            control key, ^[a-z0-9:>_.-]{1,160}$
 *   context["autter.control.route"]      route template, starts with "/", ≤ 300 chars
 *
 * A valid triple makes the occurrence an *interaction signal*: its errorType
 * is DeadClick / RageClick / FormRejected and it carries a `control-v1`
 * fingerprint, so every occurrence on one control of one route groups into
 * one issue:
 *
 *   sha256("control-v1" \0 group \0 routeTemplate \0 controlKey).hex()[:32]
 *
 * `group` is "click" for dead_click and rage_click (one issue for both) and
 * "submit" for form_rejected. No service in the input: the platform keys
 * issues per service already, and the contract fixes these four parts.
 * Anything malformed is not an interaction signal and stays a plain outcome.
 */
export const CONTROL_V1 = "control-v1";

export const INTERACTION_ERROR_TYPES = {
	dead_click: "DeadClick",
	rage_click: "RageClick",
	form_rejected: "FormRejected",
} as const;

export type InteractionKind = keyof typeof INTERACTION_ERROR_TYPES;

const INTERACTION_GROUP: Record<InteractionKind, "click" | "submit"> = {
	dead_click: "click",
	rage_click: "click",
	form_rejected: "submit",
};

export const CONTROL_KEY = /^[a-z0-9:>_.-]{1,160}$/;
const MAX_ROUTE_LENGTH = 300;

export interface InteractionSignal {
	kind: InteractionKind;
	errorType: (typeof INTERACTION_ERROR_TYPES)[InteractionKind];
	group: "click" | "submit";
	control: string;
	route: string;
}

/** The interaction signal a browser event's context describes, or null. */
export function interactionSignalOf(context: unknown): InteractionSignal | null {
	if (typeof context !== "object" || context === null || Array.isArray(context)) return null;
	const bag = context as Record<string, unknown>;
	const kind = bag["autter.interaction"];
	if (typeof kind !== "string" || !Object.hasOwn(INTERACTION_ERROR_TYPES, kind)) return null;
	const control = bag["autter.control"];
	if (typeof control !== "string" || !CONTROL_KEY.test(control)) return null;
	const route = bag["autter.control.route"];
	if (typeof route !== "string" || !route.startsWith("/") || route.length > MAX_ROUTE_LENGTH) return null;
	const k = kind as InteractionKind;
	return { kind: k, errorType: INTERACTION_ERROR_TYPES[k], group: INTERACTION_GROUP[k], control, route };
}

/** The `control-v1` fingerprint (32 lowercase hex) of an interaction signal. */
export function controlFingerprint(signal: Pick<InteractionSignal, "group" | "route" | "control">): string {
	return createHash("sha256")
		.update([CONTROL_V1, signal.group, signal.route, signal.control].join("\u0000"))
		.digest("hex")
		.slice(0, 32);
}

/**
 * The control-v1 fingerprint and its parts for an occurrence, or null when it
 * is not an interaction signal. Only browser outcomes of the three interaction
 * error types qualify, so a server error with the same attributes never does.
 */
export function controlV1Of(
	input: Pick<RuntimeOccurrenceInput, "source" | "errorType" | "attributes">,
): { fingerprint: string; parts: string[] } | null {
	if (input.source !== "browser") return null;
	const signal = interactionSignalOf(input.attributes?.context);
	if (!signal || input.errorType !== signal.errorType) return null;
	return { fingerprint: controlFingerprint(signal), parts: [signal.group, signal.route, signal.control] };
}
