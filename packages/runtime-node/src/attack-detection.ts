import type { IncomingMessage } from "node:http";
import {
	AttackSignals,
	DECOY_SECRET_MIN_LENGTH,
	attackAttributes,
	type AttackDetectionOptions,
	type DecoyRequest,
} from "@autter/runtime-core";
import { clientHash, fetchDecoyRequest, nodeDecoyRequest } from "./decoys.js";

export type { AttackDetectionOptions as AutterAttackDetectionOptions } from "@autter/runtime-core";

/** The attributes of a request that ended. `route` is null when the app matched none, or doesn't say. */
type AtEnd = (status: number, route: string | null) => Record<string, string | boolean>;

const NOTHING: AtEnd = () => ({});

let warned = false;
function hashOf(text: string): string {
	const hash = text ? clientHash(text) : "";
	if (text && !hash && !warned) {
		warned = true;
		console.warn(
			`[autter-runtime] attack detection is off: it needs the ingest key or AUTTER_DECOY_SECRET (at least ${DECOY_SECRET_MIN_LENGTH} characters)`,
		);
	}
	return hash;
}

function signalsOf<R>(option: boolean | AttackDetectionOptions<R> | undefined): { signals: AttackSignals; options: AttackDetectionOptions<R> } | null {
	if (!option) return null;
	const options = option === true ? {} : option;
	const signals = new AttackSignals(options, process.env.AUTTER_ATTACK_DETECTION);
	return signals.enabled ? { signals, options } : null;
}

function atEnd(signals: AttackSignals, view: () => DecoyRequest): AtEnd {
	return (status, route) => {
		try {
			const seen = signals.see(view());
			return seen ? attackAttributes(seen, hashOf(seen.clientText), { status, route }) : {};
		} catch {
			return {}; // the summary is sent without them
		}
	};
}

/**
 * @internal For Node requests, called when a request starts: by the time it
 * ends its socket may be gone and its URL rewritten. `address` is what the
 * framework resolved. `req.ip` is read again at the end, because the HTTP
 * instrumentation's hook runs before Express has the request.
 */
export function nodeAttackSignals(
	option: boolean | AttackDetectionOptions<IncomingMessage> | undefined,
): (req: IncomingMessage, address?: unknown) => AtEnd {
	const on = signalsOf(option);
	if (!on) return () => NOTHING;
	return (req, address) => {
		try {
			const own = on.options.clientAddress;
			const start = nodeDecoyRequest(req, address);
			const resolved = own ? own(req) : (address ?? (req as IncomingMessage & { ip?: unknown }).ip);
			return atEnd(on.signals, () => {
				const ip = own ? resolved : (resolved ?? (req as IncomingMessage & { ip?: unknown }).ip ?? start.peer);
				return { ...start, address: typeof ip === "string" ? ip : undefined };
			});
		} catch {
			return NOTHING;
		}
	};
}

/** @internal For fetch-style requests, which carry no address of their own. */
export function fetchAttackSignals(option: boolean | AttackDetectionOptions<Request> | undefined): (request: Request) => AtEnd {
	const on = signalsOf(option);
	if (!on) return () => NOTHING;
	return (request) => atEnd(on.signals, () => fetchDecoyRequest(request, on.options.clientAddress));
}
