# Architecture & Data Model

## Signal flow

```
browser app ──tiny JSON──▶ customer's same-origin relay ──▶ /v1/browser ─┐
                                                                          ├─▶ normalise → fingerprint
server app ──OTLP/HTTP────────────────────────────────────▶ /v1/traces ──┤
                                                            /v1/metrics ─┤
                                                            /v1/logs ────┘
                                                                          │
                                              ┌───────────────────────────┤
                                              ▼                           ▼
                                     ClickHouse (raw + rollups)   sink webhook (optional)
                                                                  → issue grouping in
                                                                    the consumer's Postgres
```

The ingester is **stateless**: auth key → `{orgId, repositoryId}` resolution,
normalisation, stack parsing and symbolication of browser, Node and edge
frames (against source maps uploaded to its own ClickHouse, cached in
memory), fingerprinting, ClickHouse
writes, optional forward. Anything stateful (issue lifecycle, which identity
an issue is keyed by, incidents, correlation) belongs to the consumer of the
sink webhook (Autter cloud, or your own backend).

## Tenancy & key scopes

Every ClickHouse row is keyed by `(org_id, repository_id)` and every query
must filter on both. One repository = one unit of analysis; the ingest key
carries the mapping, so a key is scoped to exactly one repo.

Three key scopes separate frontend, backend and CI credentials:

- **Server keys** (`autter_rt_…`, secret): backends only — OTLP endpoints
  and as the relay's forwarding key. Sent as a bearer header.
- **Client keys** (`autter_rtc_…`, publishable): shipped in frontend
  bundles for direct browser ingest. Restricted to `/v1/browser`, enforced
  against a per-key origin allow-list, tighter rate limits, and carried as
  a `?key=` query param because `sendBeacon` cannot set headers (only
  client keys may use `?key=`: a server or upload key there is refused with
  `401 key_in_url`). The allow-list is exact-match and required: a client
  key with no allowed origins accepts no origin. A leaked
  client key can at worst submit fake browser events for one repo — it can
  never read data or send OTLP.
- **Upload keys** (`autter_rtu_…`, secret, ingester 1.7.0+): CI only —
  `/v1/sourcemaps` and `/v1/sourcemaps/check`; every telemetry route answers
  `403 upload_key_not_allowed`. A leaked upload key can at worst upload source
  maps for one repo.

A key resolves to its tenant and, from ingester 1.9.0, to the repository's
suppression rules (see [Volume control](#volume-control)): the validator's
answer carries `suppression`, and a static `AUTTER_INGEST_KEYS` entry can
name its own.

## ClickHouse tables

With an archive bucket configured ([RETENTION.md](RETENTION.md)), occurrences,
spans, logs and LLM calls have no delete TTL: days older than the TTL below
are exported to Parquet and then dropped by the archive job, which keeps its
bookkeeping in `runtime_archive_log` and stages days in `<table>_archive_stage`.

| Table | Engine | Order by | TTL |
| --- | --- | --- | --- |
| `runtime_error_occurrences` | MergeTree (`collapsed_count` since 0021) | `(org_id, repository_id, fingerprint, occurred_at)` | 14 d |
| `runtime_spans` | MergeTree | `(org_id, repository_id, trace_id, started_at)` | 7 d |
| `runtime_logs` | ReplacingMergeTree | `(org_id, repository_id, occurred_at, event_id)` | `LOG_TTL_DAYS` (14 d) |
| `runtime_request_1m` | AggregatingMergeTree (fed by `runtime_request_1m_mv`) | `(org_id, repository_id, service, environment, route, method, bucket_at)` | 90 d |
| `runtime_route_latency_1m` | AggregatingMergeTree (fed by `runtime_route_latency_1m_mv` from the Null `runtime_route_latency_input`) | `(org_id, repository_id, service, environment, release, route, bucket_at)` | 90 d (`METRICS_TTL_DAYS`) |
| `runtime_metrics_1m` | SummingMergeTree | `(org_id, repository_id, service, environment, release, route, bucket_at)` | 90 d |
| `runtime_latency_histograms` | ReplacingMergeTree | `(org_id, repository_id, service, environment, bucket_at, point_id)` | 90 d (`METRICS_TTL_DAYS`) |
| `runtime_memory_samples` | ReplacingMergeTree | `(org_id, repository_id, service, environment, instance_id, metric, observed_at)` | 14 d |
| `runtime_platform_events` | ReplacingMergeTree | `(org_id, repository_id, event_id)` | 30 d |
| `runtime_llm_calls` | MergeTree | `(org_id, repository_id, started_at)` | 90 d |
| `runtime_profile_samples` | MergeTree | `(org_id, repository_id, service, environment, release, observed_at, profile_id)` | 7 d |
| `runtime_source_maps` | ReplacingMergeTree (`debug_id`, `content_hash` since 0016) | `(org_id, repository_id, release, filename)` | 30 d |
| `runtime_sdk_versions` | ReplacingMergeTree(`last_seen`) (`via` since 0019) | `(org_id, repository_id, service, environment, sdk_name, sdk_version)` | 90 d (`METRICS_TTL_DAYS`) |
| `runtime_ingest_drops` | SummingMergeTree(`requests`, `records`) (0018) | `(org_id, repository_id, minute, route, reason, kind, status, key_hash)` | 30 d |
| `runtime_sink_dead_letters` | ReplacingMergeTree(`dropped_at`) (0023) | `(org_id, repository_id, batch_id)` | 30 d |
| `runtime_ingester_heartbeat` | ReplacingMergeTree(`checked_at`) (0023) | `(instance_id)` | 1 d |
| `runtime_behavior_steps` | MergeTree (0025), by month | `(org_id, repository_id, toDate(ts), session_id, step_index)` | 30 d |
| `runtime_visitor_1m` | AggregatingMergeTree (0026, fed by `runtime_visitor_1m_mv`) | `(bucket_at, org_id, repository_id, service, environment, visitor)` | 7 d |

Profile uploads are server key authenticated, limited to 1 MiB, and decoded
from symbolized pprof into at most 1,000 stack samples. Source map uploads
strip `sourcesContent` and are used only to resolve browser stack positions:
by debug id first, then by release + path. See [continuous detection](CONTINUOUS-DETECTION.md)
and [readable stack traces](SOURCE-MAPS.md).

`runtime_llm_calls` is per-call, not rolled up: LLM traffic is orders of
magnitude smaller than HTTP, spend analysis needs per-call granularity
(model, tokens, prompt-cache reads and writes, `cost_usd`, `cost_source`,
`pricing_version`, user/session, and `error_type` for failed calls), and
SDKs send GenAI spans unsampled (the errors-are-100% rule applies to money
too). From 1.16.0 `input_tokens` is the total prompt, cache included, and
`cache_read_tokens` / `cache_write_tokens` / `cache_write_long_tokens` are
subsets of it; an `estimated` row with `pricing_version = ''` was priced
before cache pricing (every input token at the full input rate) and is left
as it was.

`runtime_latency_histograms` stores per-route OTLP duration histograms
(bucket bounds + counts) so latency percentiles can be computed from
unsampled metrics. `runtime_memory_samples` holds per-instance process
memory/GC gauges and `runtime_platform_events` ECS/Kubernetes OOM kills and
restarts (`POST /v1/platform-events`), which the consumer correlates with
memory incidents.

### Wide events: `runtime_logs` and `runtime_request_1m`

`runtime_logs` holds plain log records, operation summaries and (from
runtime-node 1.5.0) **request summaries** — one row per HTTP request or job,
always kept (no sampling; `LOG_TTL_DAYS` is the volume knob). Migration
0012 lifts the attributes every query filters on into columns:

| Column | Source attribute | Notes |
| --- | --- | --- |
| `kind` | `autter.operation.kind` | `request` / `operation` (1.4.0 operation summaries without it → `operation`); `''` for plain logs |
| `request_id` | `autter.request.id` | bloom-filter skip index `idx_logs_request_id` — "everything for request X" |
| `route` | `http.route` | query-stripped, id-normalised (`/orders/:id`) |
| `status_code` | `http.response.status_code` | `0` when absent |
| `error_code` | `autter.error.code` | only when it matches `CODE_PATTERN` |
| `ai_cost_usd` / `ai_calls` | `autter.operation.ai` (`cost_usd`, `calls`) or the flattened `autter.operation.ai.*` keys | AI rollup per summary |
| `visitor` (0026) | `autter.visitor`, or the `.client` of a decoy, injection, rate limit or access rule record | a keyed hash, only from apps with [attack detection](ATTACK-DETECTION.md) on |

The full event (context, steps, inline `autter.operation.logs`) stays in the
`attributes` JSON. `runtime_request_1m_mv` aggregates `kind = 'request'` rows
into `runtime_request_1m` per route/method/minute (`method` comes from the
`http.request.method` attribute). Read it with `sum(request_count)`,
`sum(failed_count)` (`outcome = 'failed'`), `sum(duration_sum_ms)` and
`quantilesMerge(0.5, 0.95)(duration_quantiles)`. The view only sees rows
inserted after it exists, and it counts every insert: a batch retried by an
exporter (after a 503 or a lost 2xx) is collapsed in `runtime_logs` by
`event_id` but counted twice in the rollup — route stats are approximate
under retries; exact per-request answers come from `runtime_logs`.

**Log promotion.** Logger-only mode and `@autter/runtime-edge` have no span
to record an exception on; they send error log records with `exception.*`
and `autter.capture.mode = "log"`. `/v1/logs` promotes such records (severity
≥ error) to server occurrences — fingerprinted, written to
`runtime_error_occurrences`, counted in `runtime_metrics_1m` (`error_count`
only: a log record names no request the rollups count) and forwarded to
the sink.

**Requests counted from their summary.** An edge function has no spans and
no `http.server.duration` histogram, so its request summary is the only
record of the request. `@autter/runtime-edge` (1.3.0+) marks every
record of a request `autter.request.counted_by = "summary"` (unless
`countRequests: false`), and `/v1/logs` (`logRollups`, log-promotion.ts)
counts a marked `kind = request` summary in `runtime_metrics_1m`:
`request_count` 1, its duration, and `error_count` 1 when it failed —
outcome `failed`, status ≥ 500, or `autter.request.error_reported` (an
error the SDK reported in the request, as an error occurrence recorded in a
request fails it on the trace path). A promoted error record carrying the
mark adds no `error_count`: its request's summary counts that failure once.
The decision is per record, so a request whose records an exporter splits
over two batches is counted once. Nothing else sets the mark: Node and
Next.js summaries are counted by the histogram or spans and never by their
summaries, and unmarked summaries and promoted records count exactly as
before. Like the request rollup above, an exporter retry after a lost 2xx
counts twice. A record is skipped when its trace id already produced an
occurrence in the same batch or, per a ClickHouse lookup, within ±60 s for
the same org/repo (the lookup ignores the candidates' own deterministic
ids, so a retried batch never dedupes against itself). A failed lookup
promotes anyway. Records without a trace id are always promoted.

`runtime_metrics_1m` is pre-aggregated per minute; readers must
`SUM(...) GROUP BY` because SummingMergeTree collapses rows at merge time,
eventually. `runtime_metrics_1m` itself stores only counts and duration sums;
per-route percentiles come from `runtime_route_latency_1m` (IP-02), keyed the
same way and fed, from the same feeds, with the latency samples behind each
point's `duration_sum_ms` (a request's own duration, or a delta histogram's
buckets spread evenly). It holds a mergeable `quantilesTDigestWeighted` state,
so `quantilesTDigestWeightedMerge(0.5, 0.95, 0.99)(duration_quantiles)` over
any window and grouping gives p50/p95/p99 in ms. Sampled spans
(`runtime_spans`) remain the source for trace-level breakdowns. Like the
request rollup, an exporter retry after a lost 2xx counts twice.

These tables also feed the dashboard's **slow-process monitor** (in the
Autter backend, not this repo): it flags processes that are slow AND
repeating a lot, then runs an automated optimization analysis that can
open a fix PR. Because regular traces are head-sampled upstream (1% by
default), the monitor takes run counts for HTTP routes from
`runtime_metrics_1m` (metric-fed, unsampled) and uses `runtime_spans`
only for percentiles and trace breakdowns. Non-HTTP work is detected
from spans alone — which is why `withProcessSpan` in
`@autter/runtime-node` exports through the always-on pipe: manual
process spans arrive unsampled, giving the monitor accurate counts.

### Occurrences are aggregation-ready at write time

`runtime_error_occurrences` holds errors **and** warnings/info
(`severity` column: `fatal | error | warning | info`) — one dataset,
sliceable by severity, rather than separate pipelines. Alongside the raw
fields, the ingester stores derived columns computed by the same
normalisers the fingerprint hashes, so aggregations never re-parse
stacks or routes in SQL:

| Column | Derivation | Aggregation use |
| --- | --- | --- |
| `fingerprint` | `code-v1`: hash of service+error code; `message-v1`: hash of source+service+type+normalised message+top frames+normalised route (see [Fingerprinting](#fingerprinting)) | the issue group key |
| `severity` | SDK-declared (`autter.severity`); `autter.unhandled` ⇒ `fatal` | errors vs warnings, alert thresholds |
| `message_normalized` | ids/numbers/quoted strings templated out | "what is this group" label |
| `route_normalized` | `/users/8812` → `/users/:id` | errors-by-endpoint, low-cardinality |
| `top_frames` (Array) | top ≤5 normalised stack frames | "point of error" drill-down |
| `first_frame` | `top_frames[1]` | single-column GROUP BY for hotspot files |
| `method` | `http.request.method` | split GET vs POST failures |
| `fingerprint_scheme` | `code-v1` when grouped by a valid error code, else `message-v1` | tell coded issues from message-grouped ones |
| `error_code` | `autter.error.code` (validated) | errors-by-code |
| `error_why` / `error_fix` / `error_link` | `autter.error.why` / `.fix` / `.link` (scrubbed; ≤1000 / ≤1000 / ≤500 chars, http(s) links only) | declared cause/remedy for triage and RCA |
| `expected` (UInt8) | `autter.error.expected` | expected business failures — recorded, never paged |
| `request_id` | `autter.request.id` (exception spans inherit it from their server span; browser failures read `x-request-id`) | join to the request summary; bloom index `idx_occ_request_id` |
| `frames` | structured frames as JSON, innermost first, ≤ 50 (`''` when the stack had none); bundled JS frames (browser, Node, edge) resolved through source maps (project-relative paths, named after the original function the position is in), in-app ones with up to 5 context lines on each side when the map carried their source (migration 0016); an in-app browser JS frame left minified carries `symbolication` (`missing_map` / `no_release` / `no_mapping`, the bundle path, release and debug id; see docs/SOURCE-MAPS.md) | stack view, RCA without re-symbolicating |
| `fingerprints` (Array) | every identity candidate, in precedence order: `manual-v1`, `code-v1`, `frames-v3`, `message-v1`, then `cause-v1` when computed (migration 0016) | find an issue's rows whatever scheme keys it: `(fingerprint = X OR has(fingerprints, X))` |
| `in_app_frames_resolved` / `in_app_frames_unresolved` (UInt16) | browser only, after symbolication: in-app frames a source map resolved, and in-app `.js`/`.mjs`/`.cjs` frames it left as parsed (no map, no release or debug id, no mapping there); `0`/`0` for server occurrences and rows before migration 0020 | the share of unresolved frames per release or issue (over 30%: upload source maps) |

Severity is deliberately **not** part of the fingerprint: the same defect
reported as a warning in one code path and an error in another stays one
group.

Retention philosophy: raw signal is short-lived; anything worth keeping
long-term (issue summaries, incident history, learnings) is derived and
stored by the sink consumer.

**Schema evolution:** the ingester migrates the database itself at boot —
baseline `CREATE IF NOT EXISTS` for fresh databases plus versioned,
idempotent migrations (`packages/otlp-ingester/src/migrations.ts`) tracked
in `<db>.schema_migrations` for existing ones. Deploying a new ingester
version *is* the schema deployment. Readers (dashboards, the Autter
backend) should treat columns as additive-only within a major version.

## Rejections and drops

The ingester counts everything it refuses or does not store, per tenant,
per minute, by route and reason, in `runtime_ingest_drops` (ingester 1.8.0,
migration `0018-runtime-ingest-drops`, compat feature `ingest_drop_counts`),
so a repository's missing telemetry has a reason. Columns: `org_id`,
`repository_id`, `minute`, `route`, `reason`, `kind`, `status` (the HTTP
status answered), `key_hash`, `requests`, `records`. It is a
SummingMergeTree: read it with `sum(requests)`, `sum(records)` and
`GROUP BY`.

Those rows are written to ClickHouse, so they cannot be written while
ClickHouse is down — exactly when `storage_unavailable` rejections pile up.
From 1.12 every ingester also keeps process-lifetime totals per route and
reason in memory, readable at any time on `/healthz` (`drops`) and
`/metrics` (`autter_ingester_dropped_requests_total`,
`autter_ingester_dropped_records_total`), so "no telemetry" and "telemetry
refused or dropped" never look the same.

`kind` says what was lost:

- `rejected`: the request got a non-2xx answer and nothing from it was
  stored. OTLP exporters retry 429 and 503, so those records usually arrive
  later; 400, 401, 403, 404, 413 and 415 are not retried.
- `dropped`: the request was accepted, but these records were not stored.
  OTLP answers name them in `partial_success` (below).
- `truncated`: the records were stored with attribute values cut or left
  out by the attribute bounds (strings past 2,048 characters, or 32,000 for
  stack keys; lists past 64 items; maps past 128 keys; nesting past 6
  levels; the 512-value budget). `records` counts the values cut. It is
  approximate: an error span's attributes are bounded once for its span row
  and again for its occurrence. Redaction and query-string stripping are
  not truncation.
- `unforwarded`: stored in ClickHouse, but the sink webhook gave up on the
  batch (route `sink`, `records` = occurrences, `requests` = batches). The
  batch is dead-lettered: kept on disk and listed with its signal range in
  `runtime_sink_dead_letters`, so it can be re-sent or replayed from
  ClickHouse (see the sink below).
- `collapsed` (1.9.0): occurrences of a looping error folded into the
  minute's sample; their count is on the sample (`collapsed_count`), their
  payloads were not stored. `records` = payloads not stored.
- `suppressed` (1.9.0): occurrences a suppression rule set by the user
  dropped or sampled out. Not stored, not forwarded, not counted in issues.

`collapsed` and `suppressed` rows have `requests` = 0: no request was
refused (a dashboard older than 1.9.0 that reads an unknown kind as a
rejection finds nothing refused in the last hour).

| Reason | Kind | Status | When |
| --- | --- | --- | --- |
| `missing_key` | rejected | 401 | no key in `Authorization`, `x-autter-key` or `?key=` |
| `key_in_url` | rejected | 401 | a server or upload key in `?key=`, where only client keys may go (URLs are logged by proxies and CDNs) |
| `unknown_key` | rejected | 401 | not a configured key, and the validator refused it: 404, 410, or a 2xx without a usable tenant (revoked, mistyped, another deployment's) |
| `key_unverified` | rejected | 503 | the key validator could not answer (unreachable, timed out, 5xx, another 4xx, an unreadable answer) and the key has no valid answer from the last 15 minutes; sent with `Retry-After` (401 before 1.12.0) |
| `upload_key_not_allowed` | rejected | 403 | an upload key (`autter_rtu_…`) on a telemetry route |
| `client_key_not_allowed` | rejected | 403 | a client key (`autter_rtc_…`) on an OTLP or source map route |
| `origin_not_allowed` | rejected | 403 | a client key without an `Origin`, or from one missing from its allow-list (an empty list allows none) |
| `key_scope_not_allowed` | rejected | 403 | a key scope this ingester does not know (never yielded today) |
| `rate_limited` | rejected | 429 | past the key's requests a minute |
| `invalid_payload` | rejected | 400 | malformed JSON or protobuf, an invalid browser envelope, platform event, profile or source map, or values the normaliser can't read (a timestamp that is not an integer) |
| `request_aborted` | rejected | 400 | the client went away before its body arrived |
| `payload_too_large` | rejected | 413 | body over `MAX_BODY_BYTES` after gzip is inflated, or a source map over 32 MiB |
| `unsupported_media_type` | rejected | 415 | an OTLP body that is neither `application/json` nor `application/x-protobuf`, a profile that is not `application/x-pprof`, or a `zstd`/`br` content encoding |
| `unknown_route` | rejected | 404 | a POST to a path the ingester does not serve (route `other`), e.g. a collector endpoint ending in `/v1/traces` |
| `internal_error` | rejected | 500 | an unexpected error |
| `storage_unavailable` | rejected | 503 | a ClickHouse write failed |
| `spans_over_limit` | dropped | 200 | spans past 5,000 in one request |
| `log_records_over_limit` | dropped | 200 | log records past 2,000 in one request (1.8.0; before, a 400 for the whole request) |
| `cumulative_histogram` | dropped | 200 | data points of cumulative `http.server.duration` / `http.server.request.duration` histograms: only delta is summable, so request counts come from server spans instead |
| `memory_point_invalid` | dropped | 200 | memory/GC points with a value, timestamp or byte unit out of range, or on a resource without `service.name` and `service.instance.id` |
| `memory_points_over_limit` | dropped | 200 | memory/GC points past 5,000 in one request |
| `invalid_event` | dropped | 202 | browser events that failed validation (an unknown type, a bad timestamp, an oversized field) |
| `events_over_limit` | dropped | 202 | browser events past 50 in one payload |
| `profile_samples_over_limit` | dropped | 202 | profile samples past the first 1,000 |
| `attributes_truncated` | truncated | 200/202 | see above |
| `sink_overflow` | unforwarded | 0 | the sink retry buffer overflowed, or one batch was bigger than all of it |
| `sink_rejected` | unforwarded | 0 | the sink consumer answered a permanent 4xx |
| `sink_gave_up` | unforwarded | 0 | `SINK_MAX_ATTEMPTS` deliveries failed |
| `collapsed` | collapsed | 200/202 | a looping error past `LOOP_COLLAPSE_AFTER` occurrences in its minute (counted on the sample when the minute's sample is stored) |
| `caught_limited` | collapsed | 200 | caught errors / deliberate fallbacks an SDK's burst limit left out, from the `autter.caught.dropped` its sent records carry |
| `suppressed` | suppressed | 200/202 | a suppression rule's `drop`, or a `sample` rule's sampled-out share |

`route` is the ingest route (`/v1/traces`, `/v1/logs`, `/v1/metrics`,
`/v1/browser`, `/v1/profiles`, `/v1/platform-events`, `/v1/sourcemaps`,
`/v1/sourcemaps/check`), `other` for unknown paths, `sink` for the webhook.
`records` is spans, log records, data points or browser events on those
routes; profile samples on `/v1/profiles` (0 for a refused profile, which
was never decoded); 1 per source map upload or platform event; 0 for a
source map check. For a refused request it is what the body held, where
that can be known: the parsed JSON is walked, a protobuf body is counted
from its wire format without being decoded, and a body that was never read
(413, a bad encoding) or not understood counts 0.

**The null tenant.** A key that does not resolve (401, or 503 while the validator can't answer) has no tenant. Those
requests are counted with `org_id = ''` and `repository_id = ''` rather than
skipped: they are the commonest silent failure (a rotated key still
deployed, a validator outage), and skipping them would leave nothing to
show. When the key has an Autter prefix (`autter_rt_`, `autter_rtc_`,
`autter_rtu_`), `key_hash` is its sha256 in hex, the same hash Autter keeps
for every key it issues, revoked ones included, so the platform can tell a
repository that one of its keys is still sending after it was revoked while
the ingester never learns whose key it was. Any other token is never hashed
or stored. Without ClickHouse (the `storage not configured` 503) nothing is
counted: there is nowhere to count it.

**Never at ingest's expense.** Counting is a synchronous in-memory update.
Rows are written in one batch every 5 s; a failed or stalled (30 s) write is
logged (once a minute at most) and its rows dropped, never retried. The
buffer holds at most 10,000 rows and 1,000 distinct key hashes between
writes; past that a new row is not counted (logged at the next write) and a
new key hash is counted without one. Shutdown writes what is buffered.

Not counted, because nothing is lost: metrics the ingester has no use for
(anything but the HTTP server duration histograms and the memory/GC
instruments) are ignored; recordings of one error merged by the trace
dedupe, status-only occurrences it drops, and log records not promoted
because their trace already produced an occurrence are deduplication. The
browser SDK's own 200-events-per-session cap is applied in the browser and
never reaches the ingester.

**OTLP partial success.** When an accepted OTLP request had records
dropped, the answer carries `partial_success` per the OTLP spec, so the
OpenTelemetry Collector (and SDKs that read it) log the loss and why:

```json
{ "partialSuccess": { "rejectedSpans": "3", "errorMessage": "3 spans rejected: one request takes at most 5000 spans; send smaller batches (OTel Collector: batch processor send_batch_max_size)." } }
```

`rejectedLogRecords` and `rejectedDataPoints` for logs and metrics (int64 as
a decimal string, the proto3 JSON form). Protobuf requests get the
`Export*ServiceResponse` message with `partial_success` set; when nothing
was dropped they still get an empty body, and JSON requests
`{"partialSuccess":{}}`. Spans past the limit, log records past the limit,
cumulative HTTP histogram points and invalid or excess memory points are
reported this way; truncation is not (the records were accepted). Browser
answers report dropped events as `{"accepted": n, "rejected": m, "issues":
[…]}`, with the first validation issues and their event index.

**Reading it** (the Autter platform's Runtime coverage panel):

```sql
-- What this repository lost in 24 h, by route and reason
SELECT route, reason, any(kind) AS kind, any(status) AS status,
       sum(requests) AS requests, sum(records) AS records, max(minute) AS last_at
FROM runtime_ingest_drops
WHERE org_id = {org:String} AND repository_id = {repo:String}
  AND minute >= now() - INTERVAL 24 HOUR
GROUP BY route, reason ORDER BY records DESC, requests DESC

-- Its revoked or unknown keys still sending (hashes from the key store)
SELECT key_hash, reason, sum(requests) AS requests, sum(records) AS records, max(minute) AS last_at
FROM runtime_ingest_drops
WHERE org_id = '' AND repository_id = '' AND key_hash IN {hashes:Array(String)}
  AND minute >= now() - INTERVAL 24 HOUR
GROUP BY key_hash, reason
```

## Volume control

Two ways the ingester keeps volume down without losing what an error
count means (1.9.0, EI-38). Both run after fingerprinting and before
anything is stored; the request and error-rate rollups (`runtime_metrics_1m`)
are computed before them and still count every error.

### Loop collapse

An error that repeats in a loop is stored as its first occurrences of the
minute plus one sample with an exact count. Compat feature `loop_collapse`,
migration `0021-occurrence-collapsed-count`.

- **Identical** means the same tenant, ingest route and arrival minute, and
  the same: legacy `fingerprint` and every `fingerprints` candidate;
  service, environment, release, source, severity and `expected`; error
  type and declared code; normalised message (`message_normalized`) and
  normalised top frames (`top_frames`); and session id (an error hitting
  many sessions is volume, not a loop, and each session must still count
  as a user). Trace, request and occurrence ids, route, timestamps,
  attributes and breadcrumbs may differ.
- The first `LOOP_COLLAPSE_AFTER` (default 10; `0` turns collapse off)
  occurrences of each window are stored and forwarded as they arrive. Every
  later one is folded: counted, not stored.
- When the minute is over (checked every 5 s), the window's newest folded
  occurrence is stored and forwarded as the sample with `collapsed_count` =
  folded − 1, so stored rows + Σ `collapsed_count` is exactly the number of
  occurrences accepted. A loop of 10,000 a minute is 11 rows and one sink
  record of `count: 9990`. The folded payloads are counted as `collapsed`
  drops.
- **Exact under retries.** A request's folds count only once its ClickHouse
  writes succeed; a request answered 503 gives them back, so the exporter's
  retry is planned the same. Ids already seen in the window are recognised,
  so a batch retried after a lost 2xx is not counted twice. A window is
  stored once no request still holds it (or four minutes after its minute,
  as a safety net; a fold committed after that is carried into the next
  write). A failed write of the samples is kept and retried every 5 s.
- **Shutdown stores every window** (SIGTERM), the minute in progress too, so
  a deploy loses nothing; the sink is already stopped by then, so the
  consumer picks those samples up from ClickHouse. Only a crash loses the
  folded counts of the minute in progress (the first occurrences of the
  minute are already stored).
- **Bounded memory** (safety, not a work cap): windows live for their
  minute; past 100,000 windows a minute or 5,000 held samples, occurrences of
  new identities pass through uncollapsed (stored as before, never lost),
  and past 500,000 folded ids a minute retry recognition stops for new
  folds. `/healthz` shows `collapse` counters (`windows`, `heldSamples`,
  `folded`, `samplesFlushed`, `overflow`, `failedFlushes`).
- Windows are per ingester process: N replicas behind a load balancer store
  up to N samples (and N × `LOOP_COLLAPSE_AFTER` occurrences) a minute per
  identity; the count stays exact. They stay per process even with
  `AUTTER_REDIS_URL` set (1.12.0), on purpose: a window holds the sample
  occurrence itself and the folds of requests whose ClickHouse writes have
  not finished (`commit` / `rollback`), so sharing it would mean a Redis
  round trip per occurrence, sample payloads in Redis, and one replica
  owning each window's flush. What sharing would save is bounded and small
  (at most N − 1 extra samples and (N − 1) × `LOOP_COLLAPSE_AFTER` rows a
  minute per identity), and nothing is miscounted without it. Trace dedupe
  needs nothing shared: it runs on one export batch. The ClickHouse lookups
  `/v1/logs` promotion makes to dedupe against recent traces are budgeted
  per tenant through the shared limiter like every other limit.

Reading an exact count from ClickHouse: per distinct `occurrence_id` (an
exporter retry can store a row twice), `1 + collapsed_count`:

```sql
SELECT sum(1 + c) AS events
FROM (SELECT occurrence_id, max(collapsed_count) AS c
      FROM runtime_error_occurrences
      WHERE org_id = {org:String} AND repository_id = {repo:String} AND fingerprint = {fp:String}
      GROUP BY occurrence_id)
```

### Suppression rules

Rules set by the user per repository in Autter (or on a static key) drop or
sample matching occurrences at ingest. Compat feature `ingest_suppression`.

```json
[
  { "id": "rsr_1", "action": "drop",
    "filters": [{ "key": "errorType", "op": "equals", "value": "AbortError" }] },
  { "id": "rsr_2", "action": "sample", "sampleRate": 0.1,
    "filters": [{ "key": "message", "op": "matches", "value": "ResizeObserver loop*" },
                { "key": "source", "op": "equals", "value": "browser" }] }
]
```

- Filter keys: `errorType`, `message`, `service`, `environment`, `route`,
  `release`, `source` (`browser` or `server`); a missing route or release is
  the empty string. Operators, all case-insensitive: `equals`, `contains`,
  `starts_with`, `matches` (a glob over the whole value, `*` = any run of
  characters, matched segment by segment in linear time: no user pattern can
  stall ingest). Values are at most 500 characters.
- All filters of a rule must match. Rules are tried in order and the first
  match decides: `drop` leaves the occurrence out; `sample` keeps
  `sampleRate` (0 < rate < 1) of them, chosen by occurrence id (so a retried
  batch keeps the same ones) and never samples out a `fatal` one.
- Delivery: the key validator's answer (`POST` to `AUTTER_KEY_VALIDATOR_URL`)
  carries `suppression: [...]`, cached with the key for 60 s, so a change
  applies within a minute. A static key entry takes the same array:
  `{"key": "…", "orgId": "…", "repositoryId": "…", "suppression": [ … ]}`.
  Invalid rules are left out on their own (a static key's are logged at
  startup); older ingesters ignore the field.
- Suppressed occurrences are not stored or forwarded and are counted as
  `suppressed` drops.

## Fingerprinting

Every occurrence carries the **legacy** identity in `fingerprint` /
`fingerprint_scheme` (`code-v1` or `message-v1`, unchanged byte-for-byte) and,
from 1.6.0, **every** applicable identity in `fingerprints`, highest
precedence first:

| Scheme | When | Hash |
| --- | --- | --- |
| `manual-v1` | the SDK sent a fingerprint override | `sha256("manual-v1\0" + service + "\0" + values.join("\u0001"))` |
| `code-v1` | a valid `autter.error.code` (then the list stops here — it is the legacy identity) | below |
| `frames-v3` | every uncoded error | below |
| `message-v1` | every uncoded error (legacy) | below |
| `cause-v1` | every uncoded error with an in-app frame somewhere in its cause chain (RF-06; after the legacy candidate) | below |

The consumer picks the issue: an explicit scheme (`manual-v1`, a platform
grouping rule, `code-v1`) wins outright; among the auto schemes the first one
that already has an issue wins, else a new issue is keyed by the highest one.
Existing `message-v1` issues therefore never regroup, and new bugs group by
`frames-v3`.

**`frames-v3`** — structural, over the parsed (and, for bundled JavaScript in
the browser, Node or an edge runtime, symbolicated) frames, innermost first:

1. Take the in-app frames in order (none → only the first frame), at most 5.
2. Token per frame: `fn + "@" + file`. `fn` drops a leading `async `/`new `,
   one leading `Object.`/`Module.`, maps `<anonymous>`/`anonymous` to `""`,
   and drops unresolved names of ≤ 2 characters (minifier output). `file` is
   the lowercased basename of the path (query/hash stripped) with every run
   of 8+ alphanumerics that contains a digit or is all uppercase replaced by
   `*` — `index-5f3a9c1e.js` → `index-*.js`.
3. The normalised message is hashed only when no frame was picked.
4. `sha256(["frames-v3", service, errorType, tokens.join("\u0001"), message].join("\0"))[:32]`.

Line and column numbers, route, source (browser vs server) and release are
never part of it: one bug stays one issue across deploys, chunk hashes,
preview domains, pages and tiers. Shared vectors:
`packages/otlp-ingester/src/fingerprint-v3-vectors.json` (and
`stack-parse-vectors.json` for the parser).

**In-app frames.** Not in-app: paths containing `node_modules/`,
`/site-packages/`, `/dist-packages/`, `/vendor/` or `/.pnpm/`; `node:` and
`internal/` paths; browser extension URLs; sources a source map lists in
`ignoreList`/`x_google_ignoreList`; Go `runtime.` and `/usr/local/go/` frames;
Python standard library frames (`<frozen …>` modules, an installation's
`lib/pythonX.Y/` or `PythonXY\Lib\` directory); JVM
`java.`/`javax.`/`kotlin.`/`jdk.` frames; .NET `System.`/`Microsoft.`
frames. Everything else is in-app.

**Python tracebacks** list the outermost frame first and are reversed. Only
the reported exception's own frames are parsed: the last top-level block of a
chained exception ("During handling of the above exception…", "The above
exception was the direct cause…"), and for an exception group (3.11+) the
group's own `|`-margined block, never its sub-exceptions.

**Symbolication at ingest.** Browser frames in `.js`/`.mjs`/`.cjs` files are
resolved through the map uploaded for the event's release and the script's
path (or its debug id) before fingerprinting. Node and edge frames are too
(RF-05), in-app ones only: by the debug id the SDK sent for the bundle
(`autter.debug_ids` on the exception event or promoted log record; input-only,
never stored), else by the release's map stored under the longest tail of the
frame's path (`/dist/server.js` for `/app/dist/server.js`; `file://` URLs and
Windows paths are made plain paths first). When the map carries function
scopes (`x_autter_scopes`, written by `autter-runtime sourcemaps upload`), a
frame is named after the innermost function containing it, with that
function's original name (`null` when anonymous or in top-level code).
Without scopes, names come from the map's `names` (the name mapped at the
caller's position); a resolved frame without one keeps its parsed name unless
that is an obviously mangled one. An in-app resolved frame gets its source
line and up to 5 lines on each side (`contextLine`, `preContext`,
`postContext`; each cut to 300 characters and scrubbed) when the map carries
that source's `sourcesContent`, which uploads keep for in-app sources only,
within the 32 MiB stored-map limit. See `docs/SOURCE-MAPS.md`.
Parsed maps (compactly decoded mappings and scope tables) are cached per
(org, repository, release, file) in an LRU bounded by `SOURCE_MAP_CACHE_MB`;
a map that would take more than half of it is used without being kept;
misses are remembered for 5 minutes. A failed lookup or a bad map leaves the frames as
parsed — it never fails ingest.

**`cause-v1`** (RF-06) — a wrapped error groups with its root cause:

```
sha256("cause-v1" + "\0" + service + "\0" + rootType + "\0" + fn + "@" + file).hex()[:32]
```

1. The cause chain, the reported exception first and the root cause last:
   JVM top-level `Caused by:` blocks (a `Suppressed:` block and the causes
   inside it are not part of it); .NET `Outer ---> Inner ---> Root` with the
   frame segments between `--- End of inner exception stack trace ---`
   markers (the first segment is the innermost exception's); Python's
   top-level traceback blocks (the first is the root); otherwise, as for
   JavaScript `cause`, the `exception.cause.N.type` and
   `exception.cause.N.stacktrace` attributes the server SDKs send
   (`runtime-core` `errorAttributes`), N = 1, 2, … until one is missing.
   Cause frames are parsed and symbolicated like the reported exception's;
   they are used for the hash only, not stored.
2. The frame: the innermost in-app frame of the root cause, else of its
   nearest wrapper that has one, and so on outward. Its token is frames-v3's
   (`fn@file`). No in-app frame anywhere in the chain: no candidate.
3. `rootType`: the root cause's error type, last segment only
   (`java.lang.IllegalStateException` → `IllegalStateException`,
   `requests.exceptions.ConnectionError` → `ConnectionError`, `A::B` → `B`),
   so a type written qualified in a stack and short in `exception.type`
   matches.

An error without a cause is its own root, so the raw `TypeError: fetch failed`
and `new Error("checkout failed", { cause })` wrapping it hash alike, and so
do a JVM, .NET or Python chain and its root reported alone. The candidate
comes **after** every existing scheme (`[manual-v1?, frames-v3, message-v1,
cause-v1?]`), and frames-v3 is unchanged: an occurrence of an issue that
already exists keeps finding it by frames-v3 or message-v1 first, so nothing
regroups. cause-v1 is reached only when neither has an issue, which for a
wrapped error whose root cause already has one is exactly when it should join
it. Issues are still created under frames-v3, so the consumer must also key a
new issue by its cause-v1 fingerprint (or record it as an alias) for that
lookup to find anything; until it does, cause-v1 is carried in shadow (a
consumer that does not know a scheme drops it) and changes no grouping. Shared
vectors: the entries of `fingerprint-v3-vectors.json` that have `causes`
(`cause` is the expected result, `null` for none) and the `causes` of the
chained stacks in `stack-parse-vectors.json`.

The two legacy schemes; `fingerprint_scheme` records which one produced a row.

**`code-v1`** — when the occurrence carries a valid `autter.error.code`
(`^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,3}$`, ≤80 chars):

```
sha256("code-v1" + "\0" + service + "\0" + code).hex()[:32]
```

Source, error type, message, stack and route are deliberately left out, so
the same code from the trace path, log promotion, the browser or an external
connector (Sentry, PostHog, Datadog, Loki, generic webhook — mapped by the
Autter backend) lands in **one issue**. Route and message stay as facets on
the occurrence rows. Test vector: `payments-api` + `billing.declined` →
`1692d304df5e4edbd3a0bbac5d7658bb`. Invalid codes (`ECONNRESET`, ids, free
text) are ignored and the error falls back to `message-v1`.

**`message-v1`** — every uncoded error, unchanged byte-for-byte from
pre-1.5.0 so existing issues never regroup:

`sha256(source + service + error_type + normalised_message + top_5_frames + normalised_route)`,
truncated to 32 hex chars.

- Message normalisation: quoted strings → `<str>`, UUIDs → `<uuid>`, long hex
  → `<hex>`, numbers → `<n>`.
- Frame normalisation: query strings and line/column offsets stripped —
  minified bundle offsets shift every deploy; file + function name are stable.
- Route normalisation: id-like path segments → `:id`
  (`/orders/812` → `/orders/:id`).

The same algorithm runs in the Autter backend so browser-relay and OTLP
occurrences group identically.

**Fingerprint override (`manual-v1`, ingester 1.6.0+)** — an SDK can decide
the grouping itself: `captureException(err, { fingerprint })` in every SDK
(browser: the event's `fingerprint` field, also settable in `beforeSend`;
server and edge: the exception event or promoted-log attribute
`autter.fingerprint`, a JSON array of strings). The normalisers carry it as
`fingerprintOverride` — strings only, at most 10, each scrubbed and cut to
200 chars — and `manualFingerprint()` (`fingerprint-override.ts`) hashes it:

```
sha256("manual-v1" + "\0" + service + "\0" + values.join("\u0001")).hex()[:32]
```

It takes precedence over every automatic scheme. Test vector: `web` +
`["chunk-load"]` → `26c6c2e4050d368f56e84b0353dfc5a3`. Grouping rules set on
the Autter platform (`rule-v1`) rank just below it.

## OTLP mapping (traces)

Resource attributes:

| OTel attribute | Field |
| --- | --- |
| `service.name` | `service` |
| `deployment.environment` / `deployment.environment.name` | `environment` |
| `service.version` | `release` |

Span-level:

- Error occurrence emitted when span status is `ERROR`, or per `exception`
  event (`exception.type`, `exception.message`, `exception.stacktrace`).
- One occurrence per thrown error (`trace-dedupe.ts`, per export batch).
  Two `exception` events are one error, merged, when they share trace,
  service, environment and release; sit on different spans, one an ancestor
  of the other in the batch; have the same type (or one is OTel JS's
  `recordException` reporting `error.code` as the type); the same normalised
  message; in-app frames that are equal or a prefix/suffix of each other;
  and are recorded within 5 s. Two events on one span, or on sibling spans,
  stay separate (a retry loop recording each attempt). The merged occurrence
  is the Autter SDK's recording (else the one with runtime-next's
  `onRequestError` context, else the one nearest the root), keeps its id,
  and takes what it lacks from the others (`autter.merged_recordings`
  counts them). A status-only `HttpServerError` / `SpanError` is dropped
  when an unhandled error-severity exception or failed outcome of the same
  service sits on an ancestor or descendant span in the batch. Spans of one
  trace exported in different batches are not compared.
- At most 5,000 spans per request; the rest are dropped, answered in
  `partial_success` and counted (`spans_over_limit`, see
  [Rejections and drops](#rejections-and-drops)).
- `route` from `http.route`, falling back to `url.path` / `http.target`
  (query-stripped).
- `status_code` from `http.response.status_code` / `http.status_code`.
- Usage rollups (`runtime_metrics_1m`, 1-minute buckets). **`request_count`
  counts requests and only requests**: server requests from the span-fed
  and metric-fed feeds below and from edge request summaries marked
  `autter.request.counted_by = "summary"` (see Requests counted from their
  summary), plus the browser's synthetic usage counters
  (`event:<name>` track events, `browser.longtask` and
  `browser.resource:*` timings), which keep their own routes. **`error_count`
  counts failed requests** (a 5xx or errored server span, or an error/fatal
  occurrence recorded in the request: once per request however many) **and
  errors outside any request** (workers, jobs, consumers, browser-only,
  logger-only log promotion, edge errors outside a counted request, a
  `captureException` span exported apart from its request): one per
  error/fatal occurrence. An error never
  adds to `request_count`; warnings and info messages add nothing.
  `duration_sum_ms` sums request latencies, so `duration_sum_ms /
  request_count` is the mean latency. `error_count / request_count` is a
  failed-request rate for a service whose errors all happen in requests;
  errors outside requests can push it past 1 (a worker has errors and no
  requests).
- Rollup rows key on the **normalized** route (id-like path segments →
  `:id`), so span-fed and metric-fed rows for the same endpoint sum
  together and the SummingMergeTree key space stays bounded;
  `runtime_metrics_1m` route values are templates, never raw paths.
  (Metric-fed rollups get their route from `http.route` on
  `http.server.duration` / `http.server.request.duration` data points —
  OTel never puts raw URL paths on metrics, so the SDK must set the route
  template; `@autter/runtime-node` does this for Express, and from 1.7.0
  for Next.js from the `next.route` template Next puts on its own spans.)
- One request is its **outermost** server span (`request-spans.ts`, per
  export batch). Walking up a span's parent links in the batch, its request
  is the highest server span reached in the same process (service,
  environment, release, `service.instance.id`); the walk stops at a parent
  missing from the batch, at another process, and where a server/consumer
  span's parent is a client/producer span (a call over the wire, even from
  a service to itself). A server span nested in another — Next.js's
  `BaseServer.handleRequest` under the HTTP instrumentation's span, some
  NestJS/Fastify setups, gRPC gateways serving in-process — adds no
  request: the request takes the best route among its server spans (an
  `http.route` template over a `url.path` / `http.target` raw path; on a
  tie the outermost span's), the outermost span's latency and minute, and
  fails when any of its server spans does. A server span whose parent is
  not in the batch counts as a request, so when an exporter splits one
  request's spans across batches, each batch counts it once.
- Which feed counts a request. Its spans count it (`request_count` 1, its
  latency, `error_count` 1 if it failed) unless the sender's metric feed
  does, which is when its outermost server span
  - carries `autter.metric_has_route` on a resource with both
    `autter.metrics_wired` and `autter.metrics_routes`
    (`@autter/runtime-node` 1.7.0+: its delta `http.server.duration`, or
    `http.server.request.duration` from the OpenTelemetry 0.222 upgrade on,
    counts every request, and it marks each request span whose data point
    got the route), or
  - carries `autter.tail_retained` on a resource with
    `autter.metrics_wired` (runtime-node's tail retention of erroring
    and slow traces ships such spans next to its metric feed).
  `adapters/python`'s `init_tracing()` (request counting on by default;
  `AUTTER_COUNT_REQUESTS=false` turns it off) sends the same
  shape: a delta histogram with a point for every request (recorded from
  every HTTP server span, sampled or not), each HTTP server span marked
  `autter.metric_has_route`, and both resource attributes.
  A request that carries `autter.tail_retained` on a resource without a
  metric feed (the Python retention in `adapters/python` with
  `count_requests` off) is counted by neither: it was exported because it failed, so it is no sample of the
  traffic, and adds only its failure, `error_count` 1, on its route.
  A metric-counted request adds no request from its spans; the metric
  already counted a 5xx as a failed request, so an error recorded in it
  adds nothing more, while an error recorded in a request the metric saw
  succeed adds `error_count` 1 (once per request) on the route its data
  point carried. `autter.metrics_wired` without `autter.metrics_routes`
  (runtime-node before 1.7.0, whose Next.js metrics have no route) is not
  enough: its spans keep feeding per-route counts, so a sampled request
  is counted by both feeds, as before. So is a 1.7.0 request whose
  metric got no route (Koa, Fastify or plain `http` without a router
  instrumentation): its span keeps the path. Other OTel senders that
  export delta HTTP duration histograms can opt in the same way (both
  resource attributes, and `autter.metric_has_route=true` on each server
  span whose data point has `http.route`); otherwise their sampled server
  spans add to the metric counts.
- What a batch cannot tell: a `captureException` span (runtime-node's
  always-on exporter) arrives in a different batch from its request, so
  its error counts even when the metric feed counted that request's 5xx;
  an error-only point lands in the minute the request started, the metric
  in the minute it was exported.
- Only **delta**-temporality histograms fold into rollups: cumulative
  points repeat lifetime totals every export, which a SummingMergeTree
  would re-add each minute; cumulative senders are covered by the
  span-fed fallback instead (so they must not set the flags). A resource
  that sends both instruments (OTel's
  `OTEL_SEMCONV_STABILITY_OPT_IN=http/dup`) is counted from
  `http.server.request.duration` only, as the latency histograms are.
  From 1.8.0 cumulative points are answered as rejected in
  `partial_success` and counted (`cumulative_histogram`).
- GenAI spans (`gen_ai.*` attributes; Vercel AI SDK inner `.doGenerate` /
  `.doStream` / `.doEmbed` spans; OpenInference `LLM` / `EMBEDDING` spans)
  additionally produce a `runtime_llm_calls` row — provider, model,
  operation, token counts with prompt-cache reads and writes, and cost
  (reported if the span carries one, else estimated, cache-aware, from the
  built-in price table). Outer AI SDK spans, in-process agent spans and
  OpenInference agent/chain/tool spans are skipped to avoid double counting.

## OTLP mapping (LLM calls)

Spans that identify an LLM provider call become one `runtime_llm_calls`
row each — no Autter-specific code required. Four attribute families are
recognised: OTel GenAI semconv, the Vercel AI SDK, OpenInference, and
Autter's own (first match wins per field):

| Field | Attributes checked |
| --- | --- |
| `provider` | `gen_ai.provider.name`, `gen_ai.system`, `ai.model.provider`, `llm.provider`, `llm.system` |
| `model` | `gen_ai.response.model`, `gen_ai.request.model`, `ai.response.model`, `ai.model.id`, `llm.model_name` |
| `operation` | `gen_ai.operation.name`, derived from Vercel span names, `llm.request.type`, the OpenInference span kind (`llm`, `embedding`) |
| `input_tokens` | `gen_ai.usage.input_tokens`, `gen_ai.usage.prompt_tokens`, `ai.usage.promptTokens`, `ai.usage.inputTokens`, `llm.token_count.prompt`, `ai.usage.tokens` — stored as the **total** prompt (see below) |
| `cache_read_tokens` | `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_read_input_tokens` (OpenLLMetry), `ai.usage.cachedInputTokens` (Vercel), `llm.token_count.prompt_details.cache_read` (OpenInference) |
| `cache_write_tokens` | `gen_ai.usage.cache_creation.input_tokens`, `gen_ai.usage.cache_creation_input_tokens` (OpenLLMetry), `llm.token_count.prompt_details.cache_write` (OpenInference) |
| `cache_write_long_tokens` | `autter.llm.cache_creation.long_ttl_tokens` (writes at the long TTL: Anthropic 1 h, OpenAI 12 h), at most `cache_write_tokens` |
| `output_tokens` | `gen_ai.usage.output_tokens`, `gen_ai.usage.completion_tokens`, `ai.usage.completionTokens`, `ai.usage.outputTokens`, `llm.token_count.completion` |
| `reasoning_tokens` | `gen_ai.usage.reasoning.output_tokens`, `gen_ai.usage.reasoning_tokens`, `ai.usage.reasoningTokens`, `llm.token_count.completion_details.reasoning` |
| `cost_usd` / `cost_source` | Reported: `autter.llm.cost_usd` → `gen_ai.usage.cost` → `ai.usage.cost` → `llm.cost.total` (`reported`). Else estimated, cache-aware, from the price table (`estimated`), else 0 (`none`) |
| `pricing_version` | The price table behind an estimate: its as-of day, or `override:<asOf>` for a price from `AUTTER_LLM_PRICES_FILE`; `''` for reported and unpriced calls, and for rows estimated before 1.16.0 |
| `user_id` | `autter.user_id`, `ai.telemetry.metadata.userId`, `enduser.id`, `user.id` |
| `session_id` | `autter.session_id`, `ai.telemetry.metadata.sessionId`, `session.id` |

**Token convention.** Input is the total prompt, cache reads and writes
included, and the cache counts are subsets of it (as the GenAI semconv
says); output includes reasoning. `autter.llm.usage_convention = "total"`
(set by Autter SDKs) says the sender already reports the total. Without it,
input is read as inclusive unless cache read + cache write exceed it, which
only an exclusive count can produce (Anthropic's API reports uncached input
apart from cache reads and writes): then the total is input + read + write.
An exclusive count whose cache tokens do not exceed its uncached input
cannot be told apart from an inclusive one and is read as inclusive, which
under-counts it; senders that report Anthropic usage exclusively should set
the marker or report the total. Before 1.16.0, `input_tokens` held whatever
the sender reported (total for OpenAI, Gemini and semconv senders,
uncached-only for Anthropic through the Autter SDK).

**Estimate.** `uncached = max(0, input − read − write)`, then uncached ×
input rate + read × cache-read rate + (write − long) × cache-write rate +
long × long-TTL write rate + output × output rate. A missing cache-read or
cache-write rate is the full input rate; a missing long-TTL rate is the
short write rate. Unknown models stay unpriced. The table, its sources and
its limits: [LLM instrumentation](LLM-INSTRUMENTATION.md#prompt-caching-and-cost).

A span qualifies when it carries a model or provider attribute. Skipped,
so nothing is counted twice: Vercel AI SDK umbrella spans
(`ai.generateText`, `ai.streamText`, …; their `.doGenerate`/`.doStream`/
`.doEmbed` children count, so retries are counted individually);
`invoke_agent` / `invoke_workflow` / `invoke_*` spans of kind INTERNAL (an
in-process agent, whose model calls are its own `chat` child spans; a
CLIENT `invoke_agent` span is a call to a remote agent service and is
kept); `execute_tool` and `create_agent` spans; OpenInference spans whose
`openinference.span.kind` is not `LLM` or `EMBEDDING`. Failed calls keep
`status = 'error'` (+ `error.type`), and any `exception` events on the span
still produce regular error occurrences, so LLM failures group into issues
like any other error.

## Browser payload (v1)

```json
{
  "version": 1,
  "sessionId": "s_48ba12",
  "service": "web-app",
  "environment": "production",
  "release": "e4a218f",
  "events": [
    {
      "type": "exception",
      "timestamp": "2026-07-21T11:22:00Z",
      "message": "Cannot read properties of undefined",
      "stack": "TypeError: ...",
      "filename": "/assets/checkout.js",
      "line": 127,
      "column": 18,
      "route": "/checkout"
    }
  ]
}
```

Declared-error context keys (runtime-browser ≥1.4.0) are lifted into the
occurrence fields above: `autter.error.code|why|fix|link|expected` (from coded
errors and `autterErrorFromResponse`) and `autter.request.id` (the
`x-request-id` header of a failed fetch/XHR). Each is validated on its own; a
malformed value is dropped without rejecting the payload.

runtime-browser ≥1.6.0 with `@autter/runtime-browser/tracing` adds a
per-event `traceId`: the W3C trace id of the `traceparent` its request sent
(`request_failure`), or of the request that just settled (`exception`,
`unhandled_rejection`). It must be 32 lowercase hex and
not all zeros, or it is dropped on its own; it is stored as the occurrence's
`trace_id`, so a browser occurrence joins the server spans of the same trace.
Browser occurrences never count as duplicates in the `/v1/logs` promotion
dedupe (a server error on the same trace is still promoted).

Event types: `exception`, `unhandled_rejection`, `session_start`, and
`track_event` (carries a `name`; counted into `runtime_metrics_1m` as
`request_count` on the synthetic route `event:<name>` — coarse usage
counters, not an analytics event store). Error and fatal events add
`error_count` 1 on their page route and no `request_count` (a browser error
is outside any server request); warnings and info messages add nothing.

Behaviour steps (ingester 1.22.0, runtime-browser 1.12.0): a `track_event`
named `autter:step` is not a usage counter. It becomes one
`runtime_behavior_steps` row, with only these context keys read:

| Key | Value |
| --- | --- |
| `from`, `to` | route templates; `from` is `""` on a page load's first step, `to` is `""` when the page hides or unloads |
| `control` | the last control used on `from` (a control-v1 key such as `click:save`) or `""` |
| `dwell` | time on `from`: `<1s`, `1-3s`, `3-10s`, `10-30s`, `30-120s`, `>120s` (`""` with `from` `""`) |
| `actions` | controls used on `from`: `0`, `1`, `2-3`, `4-7`, `8+` |
| `viewport` | `phone` (<600 px), `tablet` (<1024), `laptop` (<1440), `desktop` |
| `n` | the step's index in the session (UInt32) |

A step with any key out of shape, or a payload without `sessionId`, is
dropped whole. The ingester templates both routes again (query and hash
cut; numbers, UUIDs, 8+ hex, 6+ digits, emails, `%`/`+`/`=`/`~`, long
mixed tokens become `:id`; 300 characters at most), so an old or modified
SDK cannot store a raw id. Names starting `autter:` are reserved: the SDK
refuses them from `trackEvent`.

Synthetic sessions (ingester 1.22.0): a payload is synthetic when its
envelope has `synthetic: true`, any event's context has
`autter.synthetic: true`, or (client keys only, where the ingester sees the
browser's own request) the User-Agent carries `AutterWalk/` or
`AutterSyntheticCheck/`. From a synthetic payload the ingester stores no
`session_start`, no `track_event` (goals and steps included) and no step;
errors, outcomes, failed requests and timings are stored as usual, each
occurrence tagged `autter.synthetic: true` in its attributes.

Validation (1.8.0): the envelope (`version`, `service`, `environment`, …)
must be valid or the payload gets a 400; each event is then validated on
its own, and one that fails (a type this ingester doesn't know, a bad
timestamp, an oversized field) is dropped alone and counted
(`invalid_event`), so it no longer costs the errors in the same beacon.
Events past 50 are dropped and counted (`events_over_limit`). The 202
answer adds `rejected` and the first `issues` when any were dropped. Before
1.8.0 one invalid event, or more than 50, rejected the whole payload.

Forbidden at the schema level (rejected/stripped): full URLs with query
strings, cookies, DOM content, form values, request headers/bodies, emails.

Server-side telemetry is guarded at the source instead: the Node SDK masks
secret/PII-shaped values (tokens, keys, credentials in connection strings
and URLs, emails, card numbers) and sensitive-keyed attributes in
attributes, exception messages, stack traces and status messages, and
re-scrubs every span at export (`redactAttributes`, on by default). The
browser SDK, the relay and the Python adapter apply the same patterns.

Because old SDKs and plain OTel senders scrub nothing, the ingester scrubs
again before storage and before the sink webhook (which feeds downstream
LLM-assisted fixing): occurrence message/stack/route, span names, all
attribute bags, and LLM-call attributes (`src/redact.ts`; extend with
`AUTTER_REDACT_VALUE_PATTERNS` / `AUTTER_REDACT_KEY_PATTERNS`, JSON arrays
of regex sources). Messages containing secrets therefore fingerprint on
their scrubbed form.

Identifying attributes are dropped rather than scrubbed: the client's IP
address and port, the raw user-agent string, `host.id` / `host.ip` /
`host.mac`, and the command line and its owner. OpenTelemetry adds them by
default (resource detectors, HTTP server instrumentation) and nothing reads
them. The Node SDK drops them at export (also with `redactAttributes:
false`), the Python adapter in `RedactingSpanExporter`, and the ingester on
arrival for traces, logs and metric resources (`src/identifying.ts`). One
list, kept in parity by `test-vectors/redaction.json` (`identifying`).
`service.instance.id` and `host.name` are kept. `keepIdentifyingAttributes`
/ `AUTTER_KEEP_IDENTIFYING_ATTRIBUTES` keeps them and must be set on both
the SDK and the ingester; `dropAttributes` / `AUTTER_DROP_ATTRIBUTES` drops
more keys.

Opt-in, `hashClientIp` / `AUTTER_HASH_CLIENT_IP` with a secret salt
(`AUTTER_CLIENT_IP_SALT`, 16+ characters) adds `client.address_hash`:
HMAC-SHA256 of the normalised client address, 32 hex characters, the same in
the Node SDK, the Python adapter and the ingester (vectors:
`test-vectors/redaction.json`, `clientIpHash`). The ingester hashes only
records without a hash. No salt, no hash: there is no unsalted fallback.
A hashed IP is still pseudonymous personal data in some readings of privacy
law, which is why it is off by default.

## Sink webhook (v1)

When `AUTTER_SINK_URL` is set, each ingest batch POSTs:

```json
{
  "version": 1,
  "batchId": "5f0c9e7a-…",
  "orgId": "...",
  "repositoryId": "...",
  "occurrences": [
    {
      "occurrenceId": "...",
      "fingerprint": "...",
      "source": "server",
      "service": "payments-api",
      "environment": "production",
      "release": "e4a218f",
      "errorType": "TypeError",
      "message": "...",
      "stack": "...",
      "route": "/orders/:id",
      "statusCode": 500,
      "traceId": "...",
      "sessionId": "",
      "occurredAt": "2026-07-21T11:22:00.123Z",
      "method": "POST",
      "fingerprintScheme": "code-v1",
      "errorCode": "billing.declined",
      "why": "The card issuer rejected the charge",
      "fix": "Ask the customer for another card",
      "link": "https://docs.example.com/payments#declined",
      "expected": true,
      "requestId": "req_3f9a…"
    }
  ]
}
```

1.5.0 additions to occurrences, all optional and omitted when absent (the
payload stays `version: 1`; older consumers ignore unknown keys):
`errorCode`, `why`, `fix`, `link`, `expected`, `requestId`, `traceId`,
`route`, `method`, `statusCode`, `fingerprintScheme` (`message-v1` |
`code-v1`). `traceId`/`route`/`method`/`statusCode` used to be sent as `null`
when unknown; they are now left out instead. Occurrences promoted from
`/v1/logs` arrive through the same payload.

1.6.0 adds the optional `breadcrumbs`: the steps before the error, oldest
first, at most 30, each `{ type, at, level?, message, data? }` (`type` is
`console` | `request` | `navigation` | `click` | `log` | `custom`). They come
from browser events' `breadcrumbs` or the server exception event's
`autter.breadcrumbs` attribute, are validated, bounded (500-character
messages, 10 primitive data keys, 16 KB) and scrubbed, and are stored under
`autter.breadcrumbs` in the occurrence's `attributes` JSON.

1.6.0 additions, optional and omitted when empty: `frames` (structured
frames, innermost first, ≤ 50: `function`, `module`, `filename`, `lineno`,
`colno`, `inApp`, `resolved`, and context lines only when a map carried
`sourcesContent`), `fingerprints` (`[{ scheme, fingerprint }]`, every
candidate, highest precedence first, always ending with the legacy one) and
`fingerprintRecord` (`{ scheme: "frames-v3", parts }`: what went into the
frames-v3 fingerprint). `fingerprint` and `fingerprintScheme` keep their
legacy meaning, so an older consumer groups exactly as before.

1.11.0: in-app resolved frames carry up to 5 context lines on each side
(`preContext` / `postContext`, file order; 3 before), on server frames too
(RF-05); and `fingerprints` may end with a `cause-v1` candidate after the
legacy one (RF-06), which a consumer that does not know the scheme drops.

1.9.0 adds `count`: the occurrences the record stands for, sent only when
above 1, on a loop-collapse sample (`1 + collapsed_count`; see
[Loop collapse](#loop-collapse)). Consumers add `count ?? 1` to event counts
(issue counts, rate buckets) and treat the record as one sample for
everything else. A replay from ClickHouse reads it from `collapsed_count`.

1.18.0: `commit`, the commit the app runs: `deployment.commit`, else
`vcs.ref.head.revision`, read from the exception event, then the span or
log record, then the resource. It is sent only when it is 7 to 40
hexadecimal characters, lower-cased; nothing else of the resource is
forwarded. When the occurrence's `attributes` have no `deployment.commit`,
the SHA is stored there too. Older consumers ignore it.

Batches also carry `metrics` (1-minute usage rollup points) and `llmCalls`
(per-call LLM usage — provider, model, tokens, `costUsd`, `costSource`,
`userId`, `status`, `startedAt`) whenever the ingest produced them — same
shapes as their ClickHouse rows, additive to the v1 payload. 1.16.0 adds
`cacheReadTokens`, `cacheWriteTokens`, `cacheWriteLongTokens`,
`reasoningTokens` (0 when the span had none) and `pricingVersion` (`""`
unless the cost was estimated) to every LLM call; `inputTokens` is then the
total prompt and the cache counts are subsets of it. Batches from older
ingesters lack these fields.

### Delivery semantics

Delivery is **at-least-once, across restarts** (1.12). It is not
fire-and-forget: each batch is written to an on-disk outbox
(`SINK_OUTBOX_DIR`) before the ingest request is answered, and deleted only
once the webhook answers 2xx. Failed deliveries retry with exponential
backoff and jitter (1 s → 60 s) on network errors, timeouts, 408/429 and
5xx. When the ingester restarts — a deploy, a crash, an OOM kill — the new
process loads what the outbox holds and sends it, oldest first; on SIGTERM
it first spends up to 4 s delivering what is queued. Without an outbox
(`SINK_OUTBOX_DIR=off`) the queue is in memory only and a restart loses it,
as before 1.12.

A batch is given up on — **dead-lettered** — when the consumer answers
another 4xx (it rejected the batch; retrying the same body cannot
succeed), when it is older than `SINK_MAX_AGE_HOURS` (72 h), after
`SINK_MAX_ATTEMPTS` attempts (no limit with an outbox, 12 without), or when
the in-memory queue overflows (`SINK_MAX_BUFFERED_BATCHES` /
`SINK_MAX_BUFFERED_MB`: the oldest batch of the tenant holding the most
bytes goes first, so one flooding org cannot evict everyone else). A dead
letter is never only a log line:

- the batch stays on disk under `<SINK_OUTBOX_DIR>/dead/` with its reason
  (bounded by `SINK_DEAD_LETTER_MAX_MB`, oldest deleted first). Move a file
  back into `SINK_OUTBOX_DIR` and restart the ingester to send it again;
- a row goes to `runtime_sink_dead_letters` (tenant, `batch_id`, reason,
  counts, `signals_from` .. `signals_to`, attempts, the dead-letter file), so
  a consumer knows exactly which range to replay from ClickHouse;
- it is counted in `runtime_ingest_drops` (route `sink`, kind
  `unforwarded`) and in the process-lifetime counters on `/healthz` and
  `/metrics`.

Batches are split to stay under the Autter platform's per-batch caps (at
most 1000 occurrences, 2000 metric points and 1000 LLM calls each).

Consequences for consumers:

- **Deduplicate on `batchId`** (and per-occurrence on `occurrenceId`): a
  batch can arrive more than once — the consumer processed it but the 2xx
  was lost, or the ingester restarted mid-delivery. `batchId` is derived
  from the ingest request (tenant + exact body + part), so an exporter that
  re-sends the same request after a lost response produces the same batch
  ids too.
- **`occurrenceId` is content-derived, not random.** An OTLP exporter
  that retries an export (after a 503 from a partially-failed ClickHouse
  write, or a lost 2xx) reproduces the same ids, so per-occurrence dedupe
  holds across transport retries too.
- **ClickHouse is the recovery source.** Every forwarded signal was
  written to ClickHouse before it was queued (ingest returns 503
  otherwise). Dead letters name the range to replay; a consumer that
  reconciles by comparing counts (the Autter platform's reconciler does)
  finds it anyway. Occurrence rows carry the same `occurrence_id` the sink
  payload does, so replays deduplicate exactly.
- `/healthz` exposes delivery counters (`sink.queued`, `sink.delivered`,
  `sink.retried`, `sink.droppedOverflow`, `sink.droppedPermanent`,
  `sink.deadLettered`, `sink.restored`, `sink.durable`,
  `sink.oldestQueuedAgeSeconds`, `sink.lastFailureAt`, …) for missed-batch
  monitoring and alerting; `/metrics` has them for Prometheus. Failure
  detail is a fixed category (`sink.lastFailureReason`: `timeout`,
  `connection_error`, `http_<status>`, `error`) — raw transport errors stay
  in server logs, never in the unauthenticated health response.

### Idempotent ingest writes

One ingest request fans out to several inserts (traces: occurrences,
spans, metric points, LLM calls) and ClickHouse has no transaction across
them. When one fails the request answers 503 and the exporter re-sends the
whole body. Before 1.12 that re-added the rows that had committed: spans
twice, and in `runtime_metrics_1m` (SummingMergeTree) request and error
counts summed twice, which inflated error rates and regression counts.
Now:

- the ingester keeps receipts: per request digest (tenant, route and the
  exact body), the tables whose insert committed. A retry skips those
  tables, and a retry that arrives while the first attempt is still
  writing waits for it. Receipts live 15 minutes in memory, in a journal
  file (`INSERT_RECEIPTS_FILE`, next to the sink outbox by default) that is
  reloaded at start, so a retry after a deploy or crash is caught, and in
  Redis when `AUTTER_REDIS_URL` is set, so a retry that lands on another
  replica is caught too (a Redis failure falls back to the process's own
  receipts). A byte-identical re-send of a request that fully succeeded
  writes nothing;
- every fan-out insert also carries `insert_deduplication_token` =
  `<request digest>:<table>`, for servers that honour it. ClickHouse 24.8
  (the version the single-server deploy runs) does not for async inserts
  into plain MergeTree tables: the per-query token reaches only
  ReplicatedMergeTree's async sink, and async inserts are deduplicated by
  default only from 26.2. It does on Replicated and Shared engines with
  `async_insert_deduplicate` (sent), and on 26.2+ for plain MergeTree with
  `non_replicated_deduplication_window` (set at boot, best effort). A
  server that refuses either setting gets the insert without it (logged
  once), never a failed ingest. The receipts are what make retries safe
  on every version; the token is a second line where the server has one.

What is left: an insert that commits and a process killed before its
receipt is written (one append to a local file) can be written again by
the retry; and with several replicas and no Redis, a retry that lands on
another replica is caught only by servers that honour the token.
