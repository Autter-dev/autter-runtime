import { createHash } from "node:crypto";
import {
	decodeOtlpAttributes,
	sanitizeRuntimeContext,
	type OtlpAttribute,
	type OtlpValue,
} from "./context.js";
import { declaredLink, liftErrorFields } from "./error-fields.js";
import { fingerprintOverrideOf } from "./fingerprint-override.js";
import { normalizeRoute } from "./fingerprint.js";
import { DEBUG_IDS_ATTRIBUTE, serverDebugIds, withoutDebugIdsAttribute } from "./source-maps.js";
import { commitOf, withCommitAttribute, type RuntimeOccurrenceInput } from "./types.js";

export interface RuntimeLogRecord {
	id: string;
	service: string;
	environment: string;
	release: string;
	traceId: string;
	spanId: string;
	operationId: string;
	operation: string;
	type: "log" | "operation";
	severity: string;
	message: string;
	outcome: string;
	durationMs: number;
	attributes: Record<string, unknown>;
	occurredAt: Date;
	/** Not persisted. The record carried its own time (`timeUnixNano` or
	 * `observedTimeUnixNano`); without one `occurredAt` is the ingest time,
	 * which a retry would not repeat. */
	timestamped?: boolean;
	/** Not persisted. `autter.operation.duration_ms` was a finite number ≥ 0
	 * (`durationMs` is 0 otherwise, which is no duration to aggregate). */
	durationValid?: boolean;
	/**
	 * Lifted wide-event columns (migration 0012). `kind` is "request" for
	 * request summaries, "operation" for operation summaries (including
	 * pre-1.5.0 SDKs that never sent `autter.operation.kind`), "" for plain
	 * log records. The rest default to ""/0 when the record doesn't carry them.
	 */
	kind: "" | "request" | "operation";
	requestId: string;
	/** `http.route`, query-stripped and id-normalised. */
	route: string;
	statusCode: number;
	/** `autter.error.code`, only when it matches CODE_PATTERN. */
	errorCode: string;
	aiCostUsd: number;
	aiCalls: number;
	/**
	 * Who sent the request (migration 0026): the SDK's keyed hash of the
	 * visitor's address, from `autter.visitor` on a request summary or the
	 * `.client` attribute of a decoy, injection, rate limit or access record.
	 * "" when the SDK sent none.
	 */
	visitor: string;
	/**
	 * Not persisted on runtime_logs. Set for logger-only/edge error records
	 * (`autter.capture.mode = "log"`, severity ≥ error, or a handled warning
	 * such as `runtimeContext.degraded`, with `exception.*` present): the
	 * occurrence /v1/logs promotes into issue grouping — see log-promotion.ts.
	 */
	occurrence?: RuntimeOccurrenceInput;
}
export interface OtlpLogsRequest {
	resourceLogs?: Array<{
		resource?: { attributes?: OtlpAttribute[] };
		scopeLogs?: Array<{
			scope?: { name?: string };
			logRecords?: Array<{
				timeUnixNano?: string | number;
				observedTimeUnixNano?: string | number;
				severityNumber?: number;
				severityText?: string;
				traceId?: string;
				spanId?: string;
				body?: OtlpValue;
				attributes?: OtlpAttribute[];
			}>;
		}>;
	}>;
}

/**
 * Log records one request may carry. From 1.8.0 the ones past it are
 * rejected on their own (counted in `stats.overLimit`, answered in the OTLP
 * `partialSuccess`); before, the whole request got a 400.
 */
export const MAX_LOG_RECORDS_PER_REQUEST = 2000;

export interface NormalizeLogsStats {
	/** Records past MAX_LOG_RECORDS_PER_REQUEST: not read, not stored. */
	overLimit: number;
}

/**
 * Throws on a structurally invalid request (the caller answers 400); more
 * than 128 resources or scopes is invalid too. Records past
 * MAX_LOG_RECORDS_PER_REQUEST are skipped and counted, not refused.
 */
export function normalizeLogs(request: OtlpLogsRequest, stats?: NormalizeLogsStats): RuntimeLogRecord[] {
	if (!request || !Array.isArray(request.resourceLogs))
		throw new Error("resourceLogs must be an array");
	const rows: RuntimeLogRecord[] = [];
	if (request.resourceLogs.length > 128)
		throw new Error("too many log resources");
	for (const resource of request.resourceLogs) {
		if (
			!resource ||
			(resource.scopeLogs && !Array.isArray(resource.scopeLogs)) ||
			(resource.scopeLogs?.length ?? 0) > 128
		)
			throw new Error("invalid log scopes");
		const info = decodeOtlpAttributes(resource.resource?.attributes);
		for (const scope of resource.scopeLogs ?? []) {
			if (!scope || (scope.logRecords && !Array.isArray(scope.logRecords)))
				throw new Error("invalid log records");
			for (const record of scope.logRecords ?? []) {
				if (rows.length >= MAX_LOG_RECORDS_PER_REQUEST) {
					if (stats) stats.overLimit += 1;
					continue;
				}
				if (!record || typeof record !== "object")
					throw new Error("invalid log record");
				const attrs = decodeOtlpAttributes(record.attributes);
				let event: Record<string, unknown> = {};
				const decodedBody = decodeOtlpAttributes([
					{ key: "event", value: record.body },
				]).event;
				const body =
					typeof decodedBody === "string"
						? decodedBody
						: decodedBody == null
							? ""
							: JSON.stringify(decodedBody);
				if (
					decodedBody &&
					typeof decodedBody === "object" &&
					!Array.isArray(decodedBody)
				)
					event = sanitizeRuntimeContext(decodedBody);
				const metadata = Object.fromEntries(
					Object.entries(attrs).filter(([key]) =>
						/^autter\.(?:operation|event)\./.test(key),
					),
				);
				// Server SDKs (runtime-core errorAttributes): the debug ids of the bundles in the
				// exception's stack (RF-05) locate their source maps; read raw
				// (the sanitiser cuts long keys) and not kept.
				const { [DEBUG_IDS_ATTRIBUTE]: rawDebugIds, ...plainAttrs } = attrs;
				const attributes = withoutDebugIdsAttribute(
					sanitizeRuntimeContext({
						...metadata,
						...event,
						...plainAttrs,
					}),
				);
				const nanos = record.timeUnixNano ?? record.observedTimeUnixNano;
				const occurredAt =
					nanos === undefined
						? new Date()
						: new Date(Number(BigInt(String(nanos)) / 1_000_000n));
				if (!Number.isFinite(occurredAt.getTime()))
					throw new Error("invalid log timestamp");
				const number = Number(record.severityNumber ?? 9);
				const text = String(
					record.severityText ?? event.level ?? "",
				).toLowerCase();
				const severity =
					number >= 21 || text === "fatal"
						? "fatal"
						: number >= 17 || text === "error"
							? "error"
							: number >= 13 || /warn/.test(text)
								? "warning"
								: number < 9 || text === "debug"
									? "debug"
									: "info";
				const errorMessage =
					event.error && typeof event.error === "object"
						? (event.error as Record<string, unknown>).message
						: event.error;
				const message = String(
					sanitizeRuntimeContext({
						message: event.message ?? errorMessage ?? body,
					}).message ?? "",
				).slice(0, 4000);
				const operationId = String(
					attributes["autter.operation.id"] ?? "",
				).slice(0, 128);
				const traceId = /^[a-f0-9]{32}$/i.test(record.traceId ?? "")
					? record.traceId!.toLowerCase().replace(/^0+$/, "")
					: "";
				const spanId = /^[a-f0-9]{16}$/i.test(record.spanId ?? "")
					? record.spanId!.toLowerCase().replace(/^0+$/, "")
					: "";
				if (typeof attributes.path === "string")
					attributes.path = normalizeRoute(attributes.path.split(/[?#]/)[0]!);
				const service = String(info["service.name"] ?? "unknown").slice(0, 200);
				const environment = String(
					info["deployment.environment.name"] ??
						info["deployment.environment"] ??
						"production",
				).slice(0, 100);
				const release = String(info["service.version"] ?? "").slice(0, 200);
				const declared = liftErrorFields(attributes);
				// The sanitiser strips URL fragments; the declared docs link keeps
				// its #anchor from the raw attribute (still validated).
				const rawLink = declaredLink(
					record.attributes?.find((a) => a?.key === "autter.error.link")
						?.value?.stringValue,
				);
				if (rawLink) declared.link = rawLink;
				const rawRoute =
					typeof attributes["http.route"] === "string"
						? attributes["http.route"].split(/[?#]/)[0]!
						: "";
				const route = normalizeRoute(rawRoute).slice(0, 500);
				const status = Number(attributes["http.response.status_code"]);
				const statusCode =
					Number.isInteger(status) && status > 0 && status < 1000 ? status : 0;
				const declaredKind = attributes["autter.operation.kind"];
				const type =
					attributes["autter.event.type"] === "operation" ? "operation" : "log";
				const ai = attributes["autter.operation.ai"];
				const aiRollup =
					ai && typeof ai === "object" && !Array.isArray(ai)
						? (ai as Record<string, unknown>)
						: {};
				// Warnings too when handled: `runtimeContext.degraded` (a
				// deliberate fallback) is recorded at warning severity.
				const occurrence =
					attributes["autter.capture.mode"] === "log" &&
					(severity === "error" || severity === "fatal" ||
						(severity === "warning" && attributes["autter.handled"] === true)) &&
					hasException(attributes)
						? {
								source: "server" as const,
								severity: severity as "error" | "fatal" | "warning",
								service,
								environment,
								release: release || null,
								errorType: String(attributes["exception.type"] || "Error").slice(0, 200),
								message: String(attributes["exception.message"] || message || "Unknown error").slice(0, 4000),
								stack:
									typeof attributes["exception.stacktrace"] === "string"
										? attributes["exception.stacktrace"]
										: null,
								route: rawRoute || stringOrNull(attributes["url.path"]),
								method:
									typeof attributes["http.request.method"] === "string"
										? attributes["http.request.method"].toUpperCase().slice(0, 16)
										: null,
								statusCode: statusCode || null,
								traceId: traceId || null,
								sessionId: null,
								...promotedCommit(attributes, attrs, info),
								occurredAt,
								...declared,
								...fingerprintOverrideOf(attributes["autter.fingerprint"]),
								...serverDebugIds(rawDebugIds),
							}
						: undefined;
				rows.push({
					id: createHash("sha256")
						.update(
							JSON.stringify([
								info,
								nanos,
								traceId,
								spanId,
								severity,
								attributes,
								message,
							]),
						)
						.digest("hex")
						.slice(0, 32),
					service,
					environment,
					release,
					traceId,
					spanId,
					operationId,
					operation: String(attributes["autter.operation.name"] ?? "").slice(
						0,
						200,
					),
					type,
					severity,
					message,
					outcome: String(attributes["autter.operation.outcome"] ?? "").slice(
						0,
						30,
					),
					durationMs: Math.max(
						0,
						Number(attributes["autter.operation.duration_ms"]) || 0,
					),
					durationValid: validDuration(attributes["autter.operation.duration_ms"]),
					attributes,
					occurredAt,
					timestamped: nanos !== undefined,
					kind:
						declaredKind === "request" || declaredKind === "operation"
							? declaredKind
							: type === "operation"
								? "operation"
								: "",
					requestId: declared.requestId ?? "",
					route,
					statusCode,
					errorCode: declared.errorCode ?? "",
					aiCostUsd: nonNegative(
						attributes["autter.operation.ai.cost_usd"] ?? aiRollup.cost_usd,
					),
					aiCalls: Math.min(
						4_294_967_295,
						Math.round(
							nonNegative(attributes["autter.operation.ai.calls"] ?? aiRollup.calls),
						),
					),
					visitor: visitorOf(attributes),
					...(occurrence ? { occurrence } : {}),
				});
			}
		}
	}
	return rows;
}

/** A promoted occurrence's attributes, with the running commit (record
 * attributes first, then the resource; 7–40 hex) as `commit` and, when the
 * attributes carry none, as `deployment.commit`. The record's own
 * attributes are left as they are. */
function promotedCommit(
	attributes: Record<string, unknown>,
	attrs: Record<string, unknown>,
	info: Record<string, unknown>,
): { attributes: Record<string, unknown>; commit?: string } {
	const commit = commitOf((key) => attrs[key], (key) => info[key]);
	if (!commit) return { attributes };
	return { attributes: withCommitAttribute(attributes, commit) ?? attributes, commit };
}

function hasException(attributes: Record<string, unknown>): boolean {
	return ["exception.type", "exception.message", "exception.stacktrace"].some(
		(key) => typeof attributes[key] === "string" && attributes[key] !== "",
	);
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" && value ? value.split(/[?#]/)[0]! : null;
}

/** The `.client` attribute each kind of attack record carries, by `autter.event.type`. */
const CLIENT_OF: Record<string, string> = {
	decoy: "autter.decoy.client",
	injection: "autter.injection.client",
	rate_limit: "autter.rate_limit.client",
	access_rule: "autter.access.client",
};

function visitorOf(attributes: Record<string, unknown>): string {
	const key = CLIENT_OF[String(attributes["autter.event.type"])] ?? "autter.visitor";
	const value = attributes[key];
	return typeof value === "string" && /^[0-9a-f]{32}$/.test(value) ? value : "";
}

function validDuration(value: unknown): boolean {
	if (value === undefined || value === null || value === "" || typeof value === "boolean") return false;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0;
}

function nonNegative(value: unknown): number {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Baseline for fresh databases. The 0012 columns and request-id skip index
 * are included so a fresh DB matches a migrated one. `ttlDays` is
 * LOG_TTL_DAYS; existing tables are brought in line at boot
 * (ClickHouseStore.applyLogTtl), not here.
 */
export function logTableDDL(db: string, ttlDays = 14): string {
	return `CREATE TABLE IF NOT EXISTS ${db}.runtime_logs (
		org_id String, repository_id String, event_id String,
		service LowCardinality(String), environment LowCardinality(String), release String DEFAULT '',
		trace_id String DEFAULT '', span_id String DEFAULT '', operation_id String DEFAULT '',
		operation String DEFAULT '', event_type LowCardinality(String) DEFAULT 'log',
		severity LowCardinality(String) DEFAULT 'info', message String CODEC(ZSTD(1)),
		outcome LowCardinality(String) DEFAULT '', duration_ms Float64 DEFAULT 0,
		attributes String DEFAULT '{}' CODEC(ZSTD(1)), occurred_at DateTime64(3, 'UTC'),
		ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
		${LOG_REQUEST_COLUMNS.map((column) => column.ddl).join(", ")},
		${LOG_VISITOR_COLUMN},
		${LOG_REQUEST_ID_INDEX}
	) ENGINE = ReplacingMergeTree PARTITION BY toDate(occurred_at)
	ORDER BY (org_id, repository_id, occurred_at, event_id)
	TTL toDateTime(occurred_at) + INTERVAL ${ttlDays} DAY`;
}

/** Migration 0012 columns — shared by the baseline DDL and the migration. */
export const LOG_REQUEST_COLUMNS: Array<{ name: string; ddl: string }> = [
	{ name: "kind", ddl: "kind LowCardinality(String) DEFAULT ''" },
	{ name: "request_id", ddl: "request_id String DEFAULT ''" },
	{ name: "route", ddl: "route String DEFAULT ''" },
	{ name: "status_code", ddl: "status_code UInt16 DEFAULT 0" },
	{ name: "error_code", ddl: "error_code String DEFAULT ''" },
	{ name: "ai_cost_usd", ddl: "ai_cost_usd Float64 DEFAULT 0" },
	{ name: "ai_calls", ddl: "ai_calls UInt32 DEFAULT 0" },
];
/** Migration 0026 column, shared with the baseline DDL. */
export const LOG_VISITOR_COLUMN = "visitor String DEFAULT ''";
export const LOG_REQUEST_ID_INDEX =
	"INDEX idx_logs_request_id request_id TYPE bloom_filter GRANULARITY 4";

/**
 * Per-minute request rollup (migration 0014), fed by runtime_request_1m_mv
 * from `runtime_logs` rows with kind = 'request'. Route stats read this
 * instead of scanning raw summaries:
 *   sum(request_count), sum(failed_count), sum(duration_sum_ms),
 *   quantilesMerge(0.5, 0.95)(duration_quantiles)
 */
export function requestRollupTableDDL(db: string): string {
	return `CREATE TABLE IF NOT EXISTS ${db}.runtime_request_1m (
		org_id String, repository_id String,
		service LowCardinality(String), environment LowCardinality(String),
		route String, method LowCardinality(String), bucket_at DateTime('UTC'),
		request_count SimpleAggregateFunction(sum, UInt64),
		failed_count SimpleAggregateFunction(sum, UInt64),
		duration_sum_ms SimpleAggregateFunction(sum, Float64),
		duration_quantiles AggregateFunction(quantiles(0.5, 0.95), Float64)
	) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(bucket_at)
	ORDER BY (org_id, repository_id, service, environment, route, method, bucket_at)
	TTL bucket_at + INTERVAL 90 DAY`;
}

/**
 * The view only sees rows inserted AFTER it exists (no backfill) and is
 * created by migration 0014 only — not the baseline — because it reads the
 * 0012 columns, which an existing runtime_logs table lacks until migrations
 * run. runtime_logs is a ReplacingMergeTree keyed by a content-derived
 * event_id, so a retried batch collapses there on merge — but the view
 * aggregates every INSERT, so retries can count a summary twice. The
 * rollup is therefore approximate under exporter retries (rare: a retry
 * needs a 503 or a lost 2xx); exact per-request answers come from
 * runtime_logs itself. `method` is read from the attributes JSON since
 * runtime_logs has no method column.
 */
export function requestRollupViewDDL(db: string): string {
	return `CREATE MATERIALIZED VIEW IF NOT EXISTS ${db}.runtime_request_1m_mv
	TO ${db}.runtime_request_1m AS
	SELECT
		org_id, repository_id, service, environment, route,
		upper(JSONExtractString(attributes, 'http.request.method')) AS method,
		toDateTime(toStartOfMinute(occurred_at), 'UTC') AS bucket_at,
		count() AS request_count,
		countIf(outcome = 'failed') AS failed_count,
		sum(duration_ms) AS duration_sum_ms,
		quantilesState(0.5, 0.95)(duration_ms) AS duration_quantiles
	FROM ${db}.runtime_logs
	WHERE kind = 'request'
	GROUP BY org_id, repository_id, service, environment, route, method, bucket_at`;
}

/**
 * What each visitor did, per minute (migration 0026), fed by
 * runtime_visitor_1m_mv. Autter's attack monitor finds the few visitors worth
 * a closer look here, then reads only their rows in `runtime_logs`. Its query
 * asks for the last minutes of every organization, so time comes first in the
 * sorting key. Rows with `visitor = ''` are sign-ins whose sender is unknown.
 * Read it with sum() and uniqMerge(); like runtime_request_1m it counts a
 * retried export twice.
 */
export function visitorRollupTableDDL(db: string): string {
	return `CREATE TABLE IF NOT EXISTS ${db}.runtime_visitor_1m (
		bucket_at DateTime('UTC'),
		org_id String, repository_id String,
		service LowCardinality(String), environment LowCardinality(String),
		visitor String,
		requests SimpleAggregateFunction(sum, UInt64),
		unmatched SimpleAggregateFunction(sum, UInt64),
		not_found SimpleAggregateFunction(sum, UInt64),
		refused SimpleAggregateFunction(sum, UInt64),
		sign_ins_failed SimpleAggregateFunction(sum, UInt64),
		sign_ins_ok SimpleAggregateFunction(sum, UInt64),
		server_errors SimpleAggregateFunction(sum, UInt64),
		traps SimpleAggregateFunction(sum, UInt64),
		unmatched_routes AggregateFunction(uniq, String),
		refused_routes AggregateFunction(uniq, String),
		error_routes AggregateFunction(uniq, String)
	) ENGINE = AggregatingMergeTree PARTITION BY toDate(bucket_at)
	ORDER BY (bucket_at, org_id, repository_id, service, environment, visitor)
	TTL bucket_at + INTERVAL 7 DAY`;
}

/**
 * Created by migration 0026 only, like runtime_request_1m_mv: it reads a
 * column an existing runtime_logs lacks until then. A 5xx counts as an error
 * only on a failed request: a framework's redirect or not-found signal leaves
 * the handler as an exception too. `traps` counts decoy and injection records.
 */
export function visitorRollupViewDDL(db: string): string {
	return `CREATE MATERIALIZED VIEW IF NOT EXISTS ${db}.runtime_visitor_1m_mv
	TO ${db}.runtime_visitor_1m AS
	WITH
		kind = 'request' AS is_request,
		is_request AND JSONExtractBool(attributes, 'autter.request.auth') AS is_sign_in,
		is_request AND JSONExtractBool(attributes, 'autter.request.unmatched') AS is_unmatched,
		is_request AND NOT is_sign_in AND status_code IN (401, 403) AS is_refused,
		is_request AND status_code >= 500 AND outcome = 'failed' AS is_server_error,
		is_server_error OR (is_request AND NOT is_sign_in AND status_code IN (400, 413, 415, 422)) AS is_error,
		JSONExtractString(attributes, 'autter.request.path') AS unmatched_path
	SELECT
		toDateTime(toStartOfMinute(occurred_at), 'UTC') AS bucket_at,
		org_id, repository_id, service, environment, visitor,
		countIf(is_request) AS requests,
		countIf(is_unmatched) AS unmatched,
		countIf(is_request AND NOT is_unmatched AND NOT is_sign_in AND status_code = 404) AS not_found,
		countIf(is_refused) AS refused,
		countIf(is_sign_in AND status_code >= 400 AND status_code < 500) AS sign_ins_failed,
		countIf(is_sign_in AND status_code >= 200 AND status_code < 400) AS sign_ins_ok,
		countIf(is_server_error) AS server_errors,
		countIf(NOT is_request AND JSONExtractString(attributes, 'autter.event.type') IN ('decoy', 'injection')) AS traps,
		uniqIfState(if(unmatched_path != '', unmatched_path, route), is_unmatched) AS unmatched_routes,
		uniqIfState(route, is_refused) AS refused_routes,
		uniqIfState(route, is_error) AS error_routes
	FROM ${db}.runtime_logs
	WHERE (visitor != '' AND (kind = 'request' OR kind = ''))
		OR (kind = 'request' AND JSONExtractBool(attributes, 'autter.request.auth'))
	GROUP BY bucket_at, org_id, repository_id, service, environment, visitor`;
}
