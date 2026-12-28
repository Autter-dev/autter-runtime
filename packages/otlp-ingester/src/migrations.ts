/**
 * ClickHouse schema migrations.
 *
 * The baseline schema in clickhouse.ts uses `CREATE TABLE IF NOT EXISTS`,
 * which provisions FRESH databases but silently no-ops on existing ones —
 * so schema changes to already-deployed databases go here. Migrations run
 * automatically at ingester boot (and lazily before the first ingest),
 * strictly in array order, and each applied id is recorded in
 * `<db>.schema_migrations` so it runs exactly once per database.
 *
 * Rules for adding a migration:
 * 1. Statements MUST be idempotent (`ADD COLUMN IF NOT EXISTS`,
 *    `DROP COLUMN IF EXISTS`, `MODIFY TTL`, …) — multiple ingester
 *    replicas may boot concurrently and race; idempotency makes the race
 *    harmless. The tracking table is bookkeeping, not a lock.
 * 2. Additive only within a major version: new columns need a DEFAULT so
 *    old ingester replicas that are still running (rolling deploy) can
 *    keep inserting without naming them.
 * 3. ALSO update the baseline in clickhouse.ts `schemaStatements()` so
 *    fresh databases come up with the final shape — a migration alone
 *    only fixes existing databases.
 * 4. Never edit or reorder shipped migrations; append a corrective one.
 *
 * `{db}` is replaced with the configured database name at run time.
 *
 * Example (what adding a column looks like):
 *   {
 *     id: "0002-occurrences-sdk-version",
 *     statements: [
 *       `ALTER TABLE {db}.runtime_error_occurrences
 *          ADD COLUMN IF NOT EXISTS sdk_version String DEFAULT ''`,
 *     ],
 *   },
 */

import { heartbeatTableDDL } from "./health.js";
import { sinkDeadLettersTableDDL } from "./sink-dead-letters.js";
import {
	latencyTableDDL,
	routeLatencyInputDDL,
	routeLatencyTableDDL,
	routeLatencyViewDDL,
} from "./latency.js";
import { profileTableDDL } from "./profiles.js";
import {
	SOURCE_MAP_DEBUG_COLUMNS,
	SOURCE_MAP_DEBUG_ID_INDEX,
	sourceMapTableDDL,
} from "./source-maps.js";
import {
	LOG_REQUEST_COLUMNS,
	LOG_REQUEST_ID_INDEX,
	LOG_VISITOR_COLUMN,
	logTableDDL,
	requestRollupTableDDL,
	requestRollupViewDDL,
	visitorRollupTableDDL,
	visitorRollupViewDDL,
} from "./logs.js";
import { memoryTableDDL, platformEventTableDDL } from "./memory.js";
import { ingesterInfoTableDDL, SDK_VERSION_VIA_COLUMN, sdkVersionTableDDL } from "./sdk-versions.js";
import { ingestDropsTableDDL } from "./ingest-drops.js";
import { behaviorStepsTableDDL } from "./behavior-steps.js";

/** Migration 0013 columns — shared with the baseline DDL in clickhouse.ts. */
export const OCCURRENCE_CODE_COLUMNS: string[] = [
	"error_code String DEFAULT ''",
	"error_why String DEFAULT ''",
	"error_fix String DEFAULT ''",
	"error_link String DEFAULT ''",
	"expected UInt8 DEFAULT 0",
	"request_id String DEFAULT ''",
	"fingerprint_scheme LowCardinality(String) DEFAULT 'message-v1'",
];
export const OCCURRENCE_REQUEST_ID_INDEX =
	"INDEX idx_occ_request_id request_id TYPE bloom_filter GRANULARITY 4";

/**
 * Migration 0016 columns — shared with the baseline DDL in clickhouse.ts.
 * `frames`: the structured (symbolicated) frames as JSON, '' when none.
 * `fingerprints`: every identity candidate (manual-v1, code-v1, frames-v3,
 * message-v1 — highest precedence first, ending with the legacy one — then
 * cause-v1 when computed, RF-06), so readers find an issue keyed by ANY
 * scheme with
 * `(fingerprint = X OR has(fingerprints, X))`; rows written before 0016
 * read `[]` and still match on the legacy `fingerprint`.
 */
export const OCCURRENCE_GROUPING_COLUMNS: string[] = [
	"frames String DEFAULT '' CODEC(ZSTD(3))",
	"fingerprints Array(String) DEFAULT []",
];

/**
 * Migration 0020 columns — shared with the baseline DDL in clickhouse.ts.
 * In-app browser JS frames a source map resolved / left unresolved at
 * ingest (symbolicate.ts inAppFrameResolution); 0 and 0 for server
 * occurrences, browser ones with no in-app JS frame, and rows written
 * before 0020.
 */
export const OCCURRENCE_FRAME_RESOLUTION_COLUMNS: string[] = [
	"in_app_frames_resolved UInt16 DEFAULT 0",
	"in_app_frames_unresolved UInt16 DEFAULT 0",
];

/**
 * Migration 0021 column — shared with the baseline DDL in clickhouse.ts.
 * Loop collapse (1.9.0, loop-collapse.ts): the identical occurrences a
 * minute's collapsed sample stands for besides itself, whose payloads were
 * not stored; 0 on every other row. An exact occurrence count is, per
 * distinct `occurrence_id` (an exporter retry can store a row twice),
 * 1 + collapsed_count: `SELECT sum(1 + c) FROM (SELECT occurrence_id,
 * max(collapsed_count) AS c … GROUP BY occurrence_id)`. A metadata-only
 * ALTER with a constant default: rows written before it, and by older
 * replicas during a rolling deploy, read 0.
 */
export const OCCURRENCE_COLLAPSE_COLUMNS: string[] = ["collapsed_count UInt32 DEFAULT 0"];

/**
 * Migration 0024 columns — shared with the baseline DDL in clickhouse.ts.
 * Cache-aware LLM cost (1.16.0, llm.ts / llm-pricing.ts): prompt-cache
 * reads and writes (subsets of `input_tokens`, which is the total prompt
 * from 1.16.0), long-TTL writes (a subset of writes), reasoning (a subset
 * of `output_tokens`), and the price table that estimated `cost_usd`.
 * Rows written before 0024, and by older replicas during a rolling deploy,
 * read 0 and '': an estimated row with `pricing_version = ''` was priced
 * before cache pricing. Metadata-only ALTERs with constant defaults.
 */
export const LLM_CACHE_COLUMNS: string[] = [
	"cache_read_tokens UInt64 DEFAULT 0",
	"cache_write_tokens UInt64 DEFAULT 0",
	"cache_write_long_tokens UInt64 DEFAULT 0",
	"reasoning_tokens UInt64 DEFAULT 0",
	"pricing_version LowCardinality(String) DEFAULT ''",
];

export interface Migration {
	/** Unique, ordered id: "<serial>-<slug>". Never reuse or reorder. */
	id: string;
	statements: string[];
}

export const MIGRATIONS: Migration[] = [
	// 0001 intentionally reserved as the baseline marker: databases created
	// before the migration runner existed record it as applied without
	// running anything (the baseline CREATEs already shaped them).
	{ id: "0001-baseline", statements: [] },
	// Aggregation-ready occurrence shape: severity (warnings/info share the
	// table with errors), pre-normalised route/message, extracted stack
	// frames, and the request method — so later aggregations GROUP BY
	// stored columns instead of re-parsing stacks/routes in SQL.
	{
		id: "0002-occurrences-aggregation-columns",
		statements: [
			`ALTER TABLE {db}.runtime_error_occurrences
				ADD COLUMN IF NOT EXISTS severity LowCardinality(String) DEFAULT 'error' AFTER source`,
			`ALTER TABLE {db}.runtime_error_occurrences
				ADD COLUMN IF NOT EXISTS message_normalized String DEFAULT '' AFTER message`,
			`ALTER TABLE {db}.runtime_error_occurrences
				ADD COLUMN IF NOT EXISTS top_frames Array(String) DEFAULT [] AFTER stack`,
			`ALTER TABLE {db}.runtime_error_occurrences
				ADD COLUMN IF NOT EXISTS first_frame String DEFAULT '' AFTER top_frames`,
			`ALTER TABLE {db}.runtime_error_occurrences
				ADD COLUMN IF NOT EXISTS route_normalized String DEFAULT '' AFTER route`,
			`ALTER TABLE {db}.runtime_error_occurrences
				ADD COLUMN IF NOT EXISTS method LowCardinality(String) DEFAULT '' AFTER route_normalized`,
		],
	},
	// ZSTD compression on the fat text columns — stack traces and JSON
	// attributes compress several times better under ZSTD than the LZ4
	// default, and these columns dominate on-disk size. MODIFY COLUMN with
	// a codec is idempotent and cheap: new parts use it immediately, old
	// parts recompress on background merges.
	{
		id: "0003-compress-fat-columns",
		statements: [
			`ALTER TABLE {db}.runtime_error_occurrences
				MODIFY COLUMN stack String DEFAULT '' CODEC(ZSTD(3))`,
			`ALTER TABLE {db}.runtime_error_occurrences
				MODIFY COLUMN message String CODEC(ZSTD(1))`,
			`ALTER TABLE {db}.runtime_error_occurrences
				MODIFY COLUMN attributes String DEFAULT '{}' CODEC(ZSTD(1))`,
			`ALTER TABLE {db}.runtime_spans
				MODIFY COLUMN attributes String DEFAULT '{}' CODEC(ZSTD(1))`,
		],
	},
	// LLM observability: one row per provider call (model, tokens, cost,
	// latency, user) extracted from GenAI/Vercel-AI/Autter span attributes.
	// TTL is fixed at the 90-day default here; deployments that override
	// LLM_CALL_TTL_DAYS get it applied on fresh databases via the baseline.
	{
		id: "0004-llm-calls",
		statements: [
			`CREATE TABLE IF NOT EXISTS {db}.runtime_llm_calls (
				org_id          String,
				repository_id   String,
				service         LowCardinality(String),
				environment     LowCardinality(String),
				release         String DEFAULT '',
				trace_id        String DEFAULT '',
				span_id         String DEFAULT '',
				provider        LowCardinality(String) DEFAULT '',
				model           LowCardinality(String) DEFAULT '',
				operation       LowCardinality(String) DEFAULT '',
				input_tokens    UInt64 DEFAULT 0,
				output_tokens   UInt64 DEFAULT 0,
				cost_usd        Float64 DEFAULT 0,
				cost_source     LowCardinality(String) DEFAULT 'none',
				duration_ms     Float64 DEFAULT 0,
				status          LowCardinality(String) DEFAULT 'ok',
				error_type      String DEFAULT '',
				user_id         String DEFAULT '',
				session_id      String DEFAULT '',
				attributes      String DEFAULT '{}' CODEC(ZSTD(1)),
				started_at      DateTime64(3, 'UTC'),
				ingested_at     DateTime64(3, 'UTC') DEFAULT now64(3)
			)
			ENGINE = MergeTree
			PARTITION BY toDate(started_at)
			ORDER BY (org_id, repository_id, started_at)
			TTL toDateTime(started_at) + INTERVAL 90 DAY`,
		],
	},
	{ id: "0005-latency-histograms", statements: [latencyTableDDL("{db}")] },
	{ id: "0006-profile-samples", statements: [profileTableDDL("{db}")] },
	{ id: "0007-source-maps", statements: [sourceMapTableDDL("{db}")] },
	{ id: "0008-memory-signals", statements: [memoryTableDDL("{db}"), platformEventTableDDL("{db}")] },
	{ id: "0009-profile-instance", statements: [
		`ALTER TABLE {db}.runtime_profile_samples ADD COLUMN IF NOT EXISTS instance_id String DEFAULT ''`,
	] },
	{ id: "0010-memory-temporality", statements: [
		`ALTER TABLE {db}.runtime_memory_samples ADD COLUMN IF NOT EXISTS temporality LowCardinality(String) DEFAULT 'gauge'`,
	] },
	{ id: "0011-runtime-logs", statements: [logTableDDL("{db}")] },
	// Request wide events: request summaries share runtime_logs with
	// operations and plain logs; the lifted columns make "requests on this
	// route", "everything for request X" and "coded failures" plain column
	// filters. The skip index only covers parts written after it exists
	// (no MATERIALIZE INDEX mutation) — older rows predate request ids.
	{
		id: "0012-runtime-logs-requests",
		statements: [
			...LOG_REQUEST_COLUMNS.map(
				(column) =>
					`ALTER TABLE {db}.runtime_logs ADD COLUMN IF NOT EXISTS ${column.ddl}`,
			),
			`ALTER TABLE {db}.runtime_logs ADD ${LOG_REQUEST_ID_INDEX.replace("INDEX ", "INDEX IF NOT EXISTS ")}`,
		],
	},
	// Declared error metadata and code-based grouping (fingerprint_scheme
	// "code-v1" vs the historical "message-v1").
	{
		id: "0013-occurrence-codes",
		statements: [
			...OCCURRENCE_CODE_COLUMNS.map(
				(column) =>
					`ALTER TABLE {db}.runtime_error_occurrences ADD COLUMN IF NOT EXISTS ${column}`,
			),
			`ALTER TABLE {db}.runtime_error_occurrences ADD ${OCCURRENCE_REQUEST_ID_INDEX.replace("INDEX ", "INDEX IF NOT EXISTS ")}`,
		],
	},
	// Per-minute route rollup of request summaries. Table first, then the
	// view (which needs both the table and the 0012 columns).
	{
		id: "0014-runtime-request-1m",
		statements: [requestRollupTableDDL("{db}"), requestRollupViewDDL("{db}")],
	},
	// Version compatibility: SDK name/version seen per service, and this
	// ingester's own version + schema level for the Autter dashboard.
	{ id: "0015-runtime-compat", statements: [sdkVersionTableDDL("{db}"), ingesterInfoTableDDL("{db}")] },
	// Structured stacks and multi-scheme identity (frames-v3): the platform
	// resolves an issue from any candidate, so occurrence lookups by an
	// issue's fingerprint must match every candidate a row carried.
	{
		id: "0016-occurrence-frames-fingerprints",
		statements: OCCURRENCE_GROUPING_COLUMNS.map(
			(column) =>
				`ALTER TABLE {db}.runtime_error_occurrences ADD COLUMN IF NOT EXISTS ${column}`,
		),
	},
	// Source map debug ids (EI-13): the bundle's debug id, so a map matches
	// by the bytes it was built from whatever release the SDK reports, plus
	// the stored map's sha256 so CI skips maps it already uploaded. The
	// sorting key is unchanged: uploads still need a release.
	{
		id: "0017-source-maps-debug-id",
		statements: [
			...SOURCE_MAP_DEBUG_COLUMNS.map(
				(column) =>
					`ALTER TABLE {db}.runtime_source_maps ADD COLUMN IF NOT EXISTS ${column}`,
			),
			`ALTER TABLE {db}.runtime_source_maps ADD ${SOURCE_MAP_DEBUG_ID_INDEX.replace("INDEX ", "INDEX IF NOT EXISTS ")}`,
		],
	},
	// Rejections and drops per tenant, minute, route and reason (EI-27):
	// what the ingester refused or did not store, so a repository's missing
	// telemetry has a reason (ingest-drops.ts).
	{ id: "0018-runtime-ingest-drops", statements: [ingestDropsTableDDL("{db}")] },
	// How each service's telemetry arrived: an OpenTelemetry Collector, an
	// SDK exporter directly, or the browser relay (sdk-versions.ts).
	{
		id: "0019-sdk-versions-via",
		statements: [`ALTER TABLE {db}.runtime_sdk_versions ADD COLUMN IF NOT EXISTS ${SDK_VERSION_VIA_COLUMN}`],
	},
	// Resolved and unresolved in-app browser frames per occurrence, after
	// symbolication — the share the EI-14 source map rule reads.
	{
		id: "0020-occurrence-frame-resolution",
		statements: OCCURRENCE_FRAME_RESOLUTION_COLUMNS.map(
			(column) =>
				`ALTER TABLE {db}.runtime_error_occurrences ADD COLUMN IF NOT EXISTS ${column}`,
		),
	},
	// Loop collapse (1.9.0): the count a minute's collapsed sample carries.
	{
		id: "0021-occurrence-collapsed-count",
		statements: OCCURRENCE_COLLAPSE_COLUMNS.map(
			(column) =>
				`ALTER TABLE {db}.runtime_error_occurrences ADD COLUMN IF NOT EXISTS ${column}`,
		),
	},
	// Per-route p50/p95/p99 in the 1-minute rollups (IP-02, latency.ts): a
	// Null input table the ingester writes latency samples to, the
	// AggregatingMergeTree keyed like runtime_metrics_1m, and the view between
	// them. Additive: runtime_metrics_1m and its readers are unchanged.
	{
		id: "0022-route-latency-1m",
		statements: [routeLatencyInputDDL("{db}"), routeLatencyTableDDL("{db}"), routeLatencyViewDDL("{db}")],
	},
	// Honest readiness and a durable sink (1.12): the heartbeat row every
	// /healthz probe writes (health.ts), and one row per sink batch the
	// webhook gave up on, with the signal range to replay
	// (sink-dead-letters.ts).
	{
		id: "0023-readiness-and-sink-dead-letters",
		statements: [heartbeatTableDDL("{db}"), sinkDeadLettersTableDDL("{db}")],
	},
	// Cache-aware LLM cost (1.16.0): cache read/write/long-TTL write and
	// reasoning token counts, and the price table version, per call.
	{
		id: "0024-llm-cache-tokens",
		statements: LLM_CACHE_COLUMNS.map(
			(column) => `ALTER TABLE {db}.runtime_llm_calls ADD COLUMN IF NOT EXISTS ${column}`,
		),
	},
	// Behaviour steps (1.22.0, behavior-steps.ts): one row per route change
	// or page exit from runtime-browser 1.12.0, kept 30 days. A new table, so
	// nothing else changes; CREATE ... IF NOT EXISTS makes it idempotent.
	{ id: "0025-behavior-steps", statements: [behaviorStepsTableDDL("{db}")] },
	// Attack detection (1.23.0): who sent each request, as the SDK's keyed
	// hash, and what each visitor did per minute. The column first, then the
	// table, then the view that needs both.
	{
		id: "0026-visitors",
		statements: [
			`ALTER TABLE {db}.runtime_logs ADD COLUMN IF NOT EXISTS ${LOG_VISITOR_COLUMN}`,
			visitorRollupTableDDL("{db}"),
			visitorRollupViewDDL("{db}"),
		],
	},
];

/** The tracking table itself — created by the runner before anything else. */
export function migrationsTableDDL(db: string): string {
	return `CREATE TABLE IF NOT EXISTS ${db}.schema_migrations (
		id String,
		applied_at DateTime('UTC') DEFAULT now()
	)
	ENGINE = ReplacingMergeTree
	ORDER BY id`;
}
