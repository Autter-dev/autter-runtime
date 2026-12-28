# Version compatibility

Some Runtime features need a minimum ingester version (it adds the route or
the ClickHouse table they write to) and a minimum SDK version (it starts
sending them). When the ingester is older than the feature, the data is
dropped: the SDK gets a 404 or 400 and retries quietly. You no longer have to
match versions by hand. Runtime checks for you in three places:

1. **The SDK warns once at runtime.** `@autter/runtime-node` and
   `@autter/runtime-next` check the ingester in the background when a
   feature that needs a newer ingester is in use. Each incompatible feature
   gets one warning:

   ```text
   [autter-runtime] Operation logging needs ingester >= 1.4.0; yours is 1.3.4. Upgrade the ingester: docker pull ghcr.io/autter-dev/otlp-ingester:latest and restart it (ClickHouse migrations run at boot). See https://github.com/Autter-dev/autter-runtime/blob/main/docs/COMPATIBILITY.md
   ```

   The check never throws, never delays startup or exit, and prints nothing
   when versions match or can't be determined. It makes one `GET /v1/compat`
   request per process. It also reads the `x-autter-ingester-version` header
   on responses the SDK already receives (log export, browser relay). Turn it
   off with `initAutterServer({ compatCheck: false })` or `AUTTER_COMPAT_CHECK=0`.
   `debug: true` (or `AUTTER_DEBUG=1`) logs the result even when everything
   matches. The browser relay (`createBrowserRelayHandler`, `createAutterRelayRoute`)
   checks browser features such as CSP violation capture on the server side.
   The browser bundle sends only its version.

2. **`doctor` gives a one-shot report.**

   ```bash
   npx @autter/runtime-node doctor --endpoint https://ingest.example.com
   # also verify a key:  --key "$AUTTER_RUNTIME_KEY"   machine-readable:  --json
   ```

   It lists the Autter SDK versions installed in the current project, the
   ingester version and its ClickHouse schema level, and every feature those
   SDKs can use. Each feature is marked `ok`, `FAIL` (with the fix), or `??`
   (an ingester older than version reporting can't tell). Exit codes: `0`
   compatible, `1` mismatch or rejected key, `2` ingester unreachable. The
   endpoint defaults to `$AUTTER_ENDPOINT`, then `$AUTTER_RUNTIME_ENDPOINT`,
   then `https://otlp.autter.dev`, the same endpoint the SDK sends to
   (`$OTEL_EXPORTER_OTLP_ENDPOINT` is not used; the report notes it when set). Use it in CI or after a deploy.

   For Python services, copy `adapters/python/compat.py` next to your app:

   ```bash
   python3 compat.py doctor --endpoint https://ingest.example.com --features operation_logging
   ```

   ```python
   from compat import warn_if_incompatible  # stdlib only; daemon thread, never raises
   warn_if_incompatible(os.environ["OTEL_EXPORTER_OTLP_ENDPOINT"], ["operation_logging", "memory_metrics"])
   ```

3. **The Autter dashboard shows the status.** Repository → Settings → Runtime
   shows the ingester version, its schema level, the SDK and version each
   service sends with, and a warning with the fix for any feature your
   versions don't support.

## The ingester endpoint

`GET /v1/compat` is public, like `/healthz`, and returns no tenant data. It
returns the ingester version, the schema state (`ready`, `pending`, `failed`,
`unconfigured`), the applied migrations, and every feature in the manifest
with `available` set. Add `?features=operation_logging&sdk=@autter/runtime-node@1.3.0`
to get the evaluated `issues` too. Every response, including ingest
responses, carries `x-autter-ingester-version`.

The ingester records the SDK name and version each service sends with in
`runtime_sdk_versions`, and its own version and schema level in
`runtime_ingester_info` (migration `0015-runtime-compat`). The SDK name and
version come from the OTLP resource attributes `telemetry.distro.name` and
`telemetry.distro.version`, which the Node and Next.js SDKs set. Plain OTel
SDKs are recorded as `opentelemetry-<language>` from `telemetry.sdk.*`. The
browser SDK sends an `sdk` field. Writes are deduplicated to one row per
service, SDK, version and `via` per hour.

From 1.8.0 (migration `0019-sdk-versions-via`) each row also says how the
telemetry arrived, in `via`:

- `collector`: an OpenTelemetry Collector or a similar agent forwarded it.
  The ingester reads that from the request's User-Agent (any collector
  build: `OpenTelemetry Collector Contrib/0.120.0 (linux/amd64)`, ADOT's
  `AWS OTel Collector`, `otelcol-*`, Grafana Alloy and Agent, Fluent Bit,
  Vector) or from a `telemetry.distro.name` that is an `otelcol` build (the
  Autter collector config inserts `otelcol-contrib` for senders that set
  none). An Autter SDK behind a collector keeps its own name, so its
  compatibility checks still apply, and is still seen as collector-fed. A
  resource with no SDK identity at all that came through a collector (a
  Prometheus or file-log receiver) gets a row too, with an empty SDK name.
- `direct`: an SDK exporter sent it itself (the `OTel-OTLP-Exporter-<lang>`
  User-Agent of the OpenTelemetry SDKs, Go's `OTel Go OTLP …`, or an Autter
  SDK's distro without a collector User-Agent), or a browser sent it with a
  client key.
- `relay`: browser events forwarded with a server key (the Autter relay).
- `''`: nothing tells.

`via` is not part of the table's sorting key, so a service, SDK and version
row says how it arrived most recently.

Ingesters released before `/v1/compat` (1.4.0 and older) answer it with a
404. The SDK and `doctor` then probe the feature's own route instead. For
example, `POST /v1/logs` without a key returns 401 on 1.4.0 and 404 on older
ingesters. That still catches the most common mismatch: operation logging
against a pre-1.4.0 ingester.

## Compatibility table

This is the only list of minimum versions. Other pages link here instead of
stating their own. It is generated from
[`packages/otlp-ingester/src/compat-manifest.json`](../packages/otlp-ingester/src/compat-manifest.json),
the file the SDKs bundle, the ingester serves at `/v1/compat` and the Python
adapter embeds, and a test fails when this table and the manifest disagree.

**What "compatible release" means.** A feature works when **both** sides are
at least the version in its row: the SDK that sends it (`runtime-node` 1.4.0+
means 1.4.0 or any later release, the same as the npm range `^1.4.0` within
major version 1) and the ingester that stores it, with its ClickHouse
migrations applied. On Autter cloud the ingester is always current, so only
the SDK column matters. Self-hosted, upgrade the ingester first.
"–" means that package does not send the feature. Features with no SDK
version are things the ingester does with whatever it receives (any OTLP
sender, `@autter/runtime-cli`, or the dashboard).

Check a real setup instead of reading the table:
`npx @autter/runtime-node doctor` lists which of these are active for the
SDKs you have installed and the ingester you point it at.

<!-- compat-table:start (generated from packages/otlp-ingester/src/compat-manifest.json: node scripts/compat-table.mjs --write) -->
| Feature | Ingester | runtime-node | runtime-next | runtime-browser | runtime-edge | Route | ClickHouse migrations |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LLM call tracking (`llm_calls`) | 1.1.0+ | 1.1.0+ | 1.1.0+ | – | – |  | `0004-llm-calls` |
| Endpoint latency regression detection (`endpoint_latency`) | 1.3.1+ | 1.3.0+ | 1.3.0+ | – | – |  | `0005-latency-histograms` |
| Browser network, timing and outcome capture (`browser_network_events`) | 1.3.2+ | – | 1.3.2+ | 1.3.2+ | – |  |  |
| Profile ingestion (`profiles`) | 1.3.2+ | – | – | – | – | `/v1/profiles` | `0006-profile-samples` |
| Source map upload (`source_maps`) | 1.3.2+ | – | – | – | – | `/v1/sourcemaps` | `0007-source-maps` |
| Memory pressure detection (`memory_metrics`) | 1.3.3+ | 1.3.3+ | 1.3.3+ | – | – |  | `0008-memory-signals`, `0010-memory-temporality` |
| Platform OOM/restart events (`platform_events`) | 1.3.3+ | – | – | – | – | `/v1/platform-events` | `0008-memory-signals` |
| Browser CSP violation capture (`csp_violations`) | 1.3.4+ | – | 1.3.4+ | 1.3.3+ | – |  |  |
| Operation logging (`operation_logging`) | 1.4.0+ | 1.4.0+ | 1.4.0+ | – | – | `/v1/logs` | `0011-runtime-logs` |
| Request summaries and the per-route request rollup (`request_summaries`) | 1.5.0+ | 1.5.0+ | 1.5.0+ | – | 1.0.0+ | `/v1/logs` | `0012-runtime-logs-requests`, `0014-runtime-request-1m` |
| Coded errors and code-based grouping (`coded_errors`) | 1.5.0+ | 1.5.0+ | 1.5.0+ | 1.4.0+ | 1.0.0+ |  | `0013-occurrence-codes` |
| Breadcrumbs: the steps before an error (`breadcrumbs`) | 1.6.0+ | 1.6.0+ | 1.6.0+ | 1.6.0+ | – |  |  |
| Source map debug ids (`source_map_debug_ids`) | 1.6.0+ | – | 1.6.0+ | 1.6.0+ | – | `/v1/sourcemaps/check` | `0017-source-maps-debug-id` |
| Fingerprint override (`fingerprint_override`) | 1.6.0+ | 1.6.0+ | 1.6.0+ | 1.6.0+ | 1.1.0+ |  |  |
| Browser trace propagation (browser errors linked to server traces) (`browser_trace_propagation`) | 1.6.0+ | 1.6.0+ | 1.6.0+ | 1.6.0+ | – |  |  |
| Upload-only keys for source maps (autter_rtu_) (`sourcemap_upload_keys`) | 1.7.0+ | – | – | – | – | `/v1/sourcemaps` |  |
| Source map check by debug id (autter-runtime sourcemaps verify) (`source_map_verify`) | 1.7.0+ | – | – | – | – | `/v1/sourcemaps/check` | `0017-source-maps-debug-id` |
| Rejected and dropped records per repository (`ingest_drop_counts`) | 1.8.0+ | – | – | – | – |  | `0018-runtime-ingest-drops` |
| How each service's telemetry arrives (SDK, OpenTelemetry Collector or browser relay) (`telemetry_sender_via`) | 1.8.0+ | – | – | – | – |  | `0019-sdk-versions-via` |
| Resolved and unresolved browser frames per occurrence (`frame_resolution_counts`) | 1.8.0+ | – | – | – | – |  | `0020-occurrence-frame-resolution` |
| Suppression rules: drop or sample matching errors at ingest (`ingest_suppression`) | 1.9.0+ | – | – | – | – |  |  |
| Loop collapse: a looping error stored as one sample a minute with an exact count (`loop_collapse`) | 1.9.0+ | – | – | – | – |  | `0021-occurrence-collapsed-count` |
| Edge requests counted from their request summaries (`edge_request_counts`) | 1.10.0+ | – | – | – | 1.3.0+ | `/v1/logs` |  |
| Caught errors and deliberate fallbacks recorded as handled occurrences (`caught_errors`) | 1.11.0+ | 1.9.0+ | 1.9.0+ | 1.8.0+ | 1.4.0+ |  |  |
| Per-route p95 and p99 latency in the 1-minute rollups (`route_percentiles`) | 1.11.0+ | – | – | – | – |  | `0022-route-latency-1m` |
| Server bundles symbolicated, with source context lines (`server_source_maps`) | 1.11.0+ | 1.9.0+ | 1.9.0+ | – | 1.4.0+ | `/v1/sourcemaps` |  |
| Wrapped errors grouped with their root cause (cause-v1) (`cause_fingerprint`) | 1.11.0+ | 1.9.0+ | 1.9.0+ | – | 1.4.0+ |  |  |
| Cache-aware LLM cost (prompt-cache reads and writes) (`llm_cache_tokens`) | 1.16.0+ | 1.14.0+ | – | – | – |  | `0024-llm-cache-tokens` |
| Silent browser failures (dead clicks, rage clicks, rejected forms) grouped by control (control-v1) (`browser-interactions`) | 1.21.0+ | – | – | 1.11.0+ | – |  |  |
| Behaviour steps: how users move through the app (route templates, last control, time and controls as ranges) (`browser-behavior`) | 1.22.0+ | – | 1.13.0+ | 1.12.0+ | – |  | `0025-behavior-steps` |
| Attack detection: which visitor sent each request, as a keyed hash (`attack_detection`) | 1.23.0+ | 1.24.0+ | 1.16.0+ | – | 1.9.0+ |  | `0026-visitors` |
<!-- compat-table:end -->

Notes:

- Ingester 1.3.0 created the latency table but rejected numeric delta
  temporality, so endpoint latency needs 1.3.1.
- Ingesters older than 1.3.2 (network events) or 1.3.4 (CSP) reject the
  **whole** browser batch with a 400 when it contains a newer event type.
  Errors in the same batch are lost too. Upgrade the ingester before the
  browser SDK. From 1.8.0 an event the ingester can't validate, a newer type
  included, is dropped alone and counted (`invalid_event`); the rest of the
  batch is stored.
- `ingest_drop_counts`, `telemetry_sender_via` and `frame_resolution_counts`
  list no SDK: they are what the ingester records about the traffic it gets,
  read by the Autter dashboard (see [Rejections and drops](ARCHITECTURE.md#rejections-and-drops)).
  1.8.0 also changes three answers: an OTLP body that is neither JSON nor
  protobuf gets a 415 instead of an empty 200; more than 2,000 log records
  in one request store the first 2,000 and reject the rest in
  `partial_success` instead of a 400 for the whole request; and a value the
  normaliser can't read (a non-integer timestamp) is a 400 instead of
  stopping the process.
- `ingest_suppression` and `loop_collapse` list no SDK: they act on
  whatever arrives (see [Volume control](ARCHITECTURE.md#volume-control)).
  An ingester before 1.9.0 ignores the suppression rules in the key
  validator's answer and stores every occurrence. The SDK options
  `sampleRate` / `ignoreErrors` (`runtime-node`/`runtime-next` 1.8.0,
  `runtime-edge` 1.2.0) and `sampleRate` / `ignoreErrors` / `denyUrls`
  (`@autter/runtime-browser/filters`, 1.7.0) need no ingester support.
- Ingesters older than 1.6.0 accept a browser event's `traceId` but drop it
  (the event itself is stored), so browser errors are not linked to server
  traces until the ingester is upgraded. The relay warns once.
- `sourcemap_upload_keys` and `source_map_verify` list no SDK: they are used
  by `@autter/runtime-cli` (1.2.0: `sourcemaps setup` and `verify`), a build
  tool that reports no SDK version to the ingester. Older CLIs already send
  `autter_rtu_…` keys; only the ingester decides whether they work.
- `llm_cache_tokens` (ingester 1.16.0, migration `0024-llm-cache-tokens`)
  prices prompt-cache reads and writes, from any sender that reports them
  ([LLM instrumentation](LLM-INSTRUMENTATION.md#prompt-caching-and-cost)).
  `runtime-node` 1.14.0 reports Anthropic's cache tokens as part of the input
  total; an older ingester prices all of that input at the full input rate,
  so upgrade the ingester before the SDK. An older ingester also drops the
  cache columns from the sink payload's `llmCalls`.
- `browser-behavior` (ingester 1.22.0, migration `0025-behavior-steps`):
  behaviour steps travel as a `track_event` named `autter:step`, so every
  relay and ingester accepts them. An ingester before 1.22.0 counts each step
  as a usage event on the route `event:autter:step` in `runtime_metrics_1m`
  and stores no step; upgrade the ingester before `runtime-browser` 1.12.0.
  The synthetic mark (WebDriver, `AutterWalk/`, `AutterSyntheticCheck/`) is on
  the payload (`synthetic: true`, forwarded by the `runtime-node` relay from
  1.20.0, dropped by older relays) and on each event's context
  (`autter.synthetic`, forwarded by every relay); an ingester before 1.22.0
  stores synthetic sessions and goals as real ones.
- Upgrade order: ingester first (its migrations run at boot), then SDKs.

## Adding a feature

Append an entry to `compat-manifest.json`. Give the first ingester release
that stores the feature, its migrations, its route (if it has its own), and
the first SDK releases that emit it. The ingester's `compat.test.ts` checks
ids, migrations, routes and versions against the code: every version must be
at most that package's `package.json` version, so a feature for the next
release bumps the packages it names in the same change (an ingester or SDK
built from `main` must never report itself too old for its own features).
The Python parity test fails until `adapters/python/compat.py` gets the same
manifest.
