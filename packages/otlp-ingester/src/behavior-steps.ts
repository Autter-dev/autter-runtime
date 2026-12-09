import { CONTROL_KEY } from "./fingerprint-control.js";
import { normalizeRoute } from "./fingerprint.js";

/**
 * Behaviour steps (runtime-browser 1.12.0, ingester 1.22.0): how real users
 * move through an app, content-free. The SDK sends one `track_event` named
 * `autter:step` per route change and one when the page hides or unloads. No
 * new event type, so older relays and ingesters accept them (an ingester
 * before 1.22.0 counts them as `event:autter:step` in runtime_metrics_1m).
 *
 *   context.from      route left, templated; "" for a page load's first step
 *   context.to        route arrived at, templated; "" when the page hides/unloads
 *   context.control   last control used on `from` (control-v1 key) or ""
 *   context.dwell     time on `from`: <1s 1-3s 3-10s 10-30s 30-120s >120s ("" with from "")
 *   context.actions   controls used on `from`: 0 1 2-3 4-7 8+
 *   context.viewport  phone tablet laptop desktop
 *   context.n         the step's index in the session
 *
 * Each step is validated field by field and becomes a runtime_behavior_steps
 * row; a step with any field out of shape is dropped whole. Routes are
 * templated again here with the stricter of the SDK's and the ingester's
 * rules, so an old or modified SDK cannot store a raw id, email or token.
 */

export const BEHAVIOR_STEP_EVENT = "autter:step";
export const STEP_DWELL = ["<1s", "1-3s", "3-10s", "10-30s", "30-120s", ">120s"];
export const STEP_ACTIONS = ["0", "1", "2-3", "4-7", "8+"];
export const STEP_VIEWPORTS = ["phone", "tablet", "laptop", "desktop"];
export const MAX_STEP_ROUTE = 300;
/** Days a step is kept (the table's TTL). */
export const BEHAVIOR_STEP_TTL_DAYS = 30;

export interface BehaviorStep {
	service: string;
	environment: string;
	release: string | null;
	sessionId: string;
	occurredAt: Date;
	stepIndex: number;
	fromRoute: string;
	toRoute: string;
	control: string;
	dwell: string;
	actions: string;
	viewport: string;
}

/**
 * runtime-browser's routeTemplate rules (a number, UUID or 16+ hex; 6 or more
 * digits; longer than 80; longer than 19 and mixing letters with digits or
 * cases) plus: any character but letters, digits, `_`, `.`, `:` and `-`
 * (an email, encoded text, base64, a home directory).
 */
const ID_SEGMENT = /^(\d+|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{16,})$|(\d\D*){6}|[^\w.:-]/i;

function idSegment(segment: string): boolean {
	return ID_SEGMENT.test(segment) || segment.length > 80 ||
		(segment.length > 19 && /[a-z]/i.test(segment) && /\d|[A-Z].*[a-z]|[a-z].*[A-Z]/.test(segment));
}

/**
 * A step route as stored: "" stays "", a path loses its query and hash, every
 * id-like segment becomes `:id` (the SDK's rules, then normalizeRoute's), cut
 * to 300. Null when it is not a path.
 */
export function stepRoute(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	if (raw === "") return "";
	const path = raw.split(/[?#]/)[0]!;
	if (!path.startsWith("/")) return null;
	const templated = path.split("/").map((segment) => (idSegment(segment) ? ":id" : segment)).join("/");
	return normalizeRoute(templated).slice(0, MAX_STEP_ROUTE);
}

/** A control key as the SDK builds it (`click:…` or `submit:…`, control-v1 shape), or "". */
function stepControl(raw: unknown): string | null {
	if (raw === "") return "";
	return typeof raw === "string" && CONTROL_KEY.test(raw) && /^(click|submit):./.test(raw) ? raw : null;
}

const oneOf = (raw: unknown, allowed: string[]): string | null =>
	typeof raw === "string" && allowed.includes(raw) ? raw : null;

/** The step a `track_event` named `autter:step` describes, or null when any field is out of shape. */
export function behaviorStepOf(
	event: { name?: string | undefined; timestamp: string; context?: Record<string, unknown> | undefined },
	envelope: { service: string; environment: string; release?: string | undefined; sessionId?: string | undefined },
): BehaviorStep | null {
	if (event.name !== BEHAVIOR_STEP_EVENT || !envelope.sessionId) return null;
	const context = event.context;
	if (typeof context !== "object" || context === null || Array.isArray(context)) return null;
	const fromRoute = stepRoute(context.from);
	const toRoute = stepRoute(context.to);
	const control = stepControl(context.control);
	const actions = oneOf(context.actions, STEP_ACTIONS);
	const viewport = oneOf(context.viewport, STEP_VIEWPORTS);
	// A page load's first step has no route behind it, so no dwell.
	const dwell = context.from === "" ? (context.dwell === "" ? "" : null) : oneOf(context.dwell, STEP_DWELL);
	const n = context.n;
	if (
		fromRoute === null || toRoute === null || (fromRoute === "" && toRoute === "") ||
		control === null || actions === null || viewport === null || dwell === null ||
		typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 0xffff_ffff
	) return null;
	const occurredAt = new Date(event.timestamp);
	if (Number.isNaN(occurredAt.getTime())) return null;
	return {
		service: envelope.service,
		environment: envelope.environment,
		release: envelope.release ?? null,
		sessionId: envelope.sessionId,
		occurredAt,
		stepIndex: n,
		fromRoute,
		toRoute,
		control,
		dwell,
		actions,
		viewport,
	};
}

/**
 * One row per step, kept 30 days. Partitioned by month like
 * runtime_metrics_1m; ordered so one session's steps read in order. Shared
 * by migration 0025 and the baseline schema.
 */
export function behaviorStepsTableDDL(db: string): string {
	return `CREATE TABLE IF NOT EXISTS ${db}.runtime_behavior_steps (
		org_id         String,
		repository_id  String,
		service        LowCardinality(String),
		environment    LowCardinality(String),
		release        String DEFAULT '',
		session_id     String,
		ts             DateTime64(3, 'UTC'),
		step_index     UInt32,
		from_route     String DEFAULT '',
		to_route       String DEFAULT '',
		control        String DEFAULT '',
		dwell          LowCardinality(String) DEFAULT '',
		actions        LowCardinality(String) DEFAULT '',
		viewport       LowCardinality(String) DEFAULT ''
	)
	ENGINE = MergeTree
	PARTITION BY toYYYYMM(ts)
	ORDER BY (org_id, repository_id, toDate(ts), session_id, step_index)
	TTL toDateTime(ts) + INTERVAL ${BEHAVIOR_STEP_TTL_DAYS} DAY`;
}
