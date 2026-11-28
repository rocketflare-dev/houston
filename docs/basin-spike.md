# Basin spike (Phase 0)

Go/no-go on Basin for log and trace search, measured on 28 Nov 2026 with wrangler 4.169.

**Verdict: go.** A typical query has a p50 of 1.7–2.6 s, under the ~3 s gate, and the latency hardly depends on the
window or the filters. At p95 it's 2.5–4.5 s, and up to 7–11 s for the first queries after compaction rewrites the
files. Freshness is about 70 s (p50) at a 60 s roll interval. A query costs almost nothing: nearly every one stays under
the 10 MB minimum. Two limits shape the design. Partitioning by `project_id` isn't possible, and invalid rows are
dropped or quietly coerced, so Phase 1 must validate rows before sending them.

## Setup (your account)

```bash
npx wrangler r2 bucket create houston-dev
npx wrangler basin catalog enable houston-dev                     # warehouse <ACCOUNT_ID>_houston-dev
npx wrangler basin catalog compaction enable houston-dev --target-size 128 --token "$TOKEN"
npx wrangler basin pipelines streams create logs_v1 --schema-file scripts/spike/logs_v1.schema.json   # HTTP ingest, auth on
npx wrangler basin pipelines sinks create logs_v1_sink --type r2-data-catalog --bucket houston-dev \
  --namespace houston --table logs_v1 --catalog-token "$TOKEN" --compression zstd --roll-interval 60
npx wrangler basin pipelines create logs_v1_pipeline --sql "INSERT INTO logs_v1_sink SELECT * FROM logs_v1"
```

- Schema (`scripts/spike/logs_v1.schema.json`):
  - Required: `project_id`, `ts` (timestamp), `service`, `severity`.
  - Optional: `body`, `trace_id`, `span_id`, `http_method`, `http_route`, `http_status` (int32), `env`.
  - `resource` and `attributes` are `json`.
  - Basin adds `__ingest_ts` itself and partitions the table by day on it.
- Credentials:
  - Wrangler's OAuth login is enough for the bucket, enabling the catalog, the stream, the sink and the pipeline.
  - The sink's `--catalog-token`, compaction's `--token`, Basin SQL and authenticated HTTP ingest each need an account
    API token with R2 Storage Edit, Data Catalog Edit, SQL Read and Pipelines Send. One such token covers all four.
  - Wrangler doesn't use the OAuth login for Basin SQL.
- Version notes:
  - This wrangler version's `sinks create --type` accepts `r2` and `r2-data-catalog` (not yet `basin-catalog`).
  - The sink's default target row group size is 1024 MB.

## Load

`scripts/spike/load.ts` sent **2,000,000 rows** (1.04 GB of JSON) over 60 minutes, with no failures.
- The data covers 3 projects (60/30/10 % of rows) and 12 services.
- Severity mix: DEBUG 20 %, INFO 60 %, WARN 12 %, ERROR 7 %, FATAL 1 %.
- 60 % of rows have HTTP fields and 80 % have trace ids. Attributes vary, including nested objects.
- Rows were sent in `ts` order: 2 hours of `ts` packed into 1 hour of sending. So `ts` trails `__ingest_ts` by 1–2 h, as
  a backfill would.
- All 2,000,000 rows were queryable 40 s after the last send.
- Stored as Parquet: 57 data files, 121 MB, before compaction. Compaction produced 1 file of 113.6 MB, about 9× smaller
  than the JSON.

## Measurements

Latency is wall time from a laptop to the REST endpoint over the public internet, so it includes network round trips.
For scale, a query that is rejected straight away (SQL with no table) still takes 0.6–1.1 s. "MB" is `bytes_scanned`
from the response. 5–7 runs per query.

### 1. Freshness (60 s roll interval)

| | send → queryable |
|---|---|
| first flush (new sink: table created on first write) | 129 s |
| steady state, 6 runs during the load | p50 71 s, p95 95 s (min 47 s, max 95 s) |

The polling interval was 5 s. The first flush was faster than the 3–7 minutes the docs suggest.

### 2–4. Query latency and scan size, 1-hour window, `p_alpha` (60 % of rows)

The table had 2 M rows covering 2 h of `ts`. "Pre" means 57 files before compaction. "Post" means 1 file after.

| query | pre p50 / p95 ms | pre MB | post p50 / p95 ms | post MB |
|---|---|---|---|---|
| q1 search: project + severity + service + ts, `ORDER BY ts DESC LIMIT 100` | 2367 / 4425 | 8.8 | 1973 / 7437 | 12.0 |
| q1i same + `__ingest_ts` window | 3426 / 3987 | 14.6 | 2799 / 10837 | 14.4 |
| q1u same filters, no ORDER BY | 2028 / 2531 | 2.9 | 1751 / 1907 | 2.3 |
| q2 `date_bin` 1-minute histogram by severity | 1959 / 2801 | 7.1 | 2158 / 2842 | 8.8 |
| q2i same + `__ingest_ts` | 1956 / 2961 | 6.4 | 2532 / 3425 | 8.8 |
| q3 JSON filter `json_get_str(attributes,'error.type') = …` + extract, LIMIT 100 | 2258 / 2758 | 12.8 | 3454 / 7206 | 36.6 |
| q3agg `AVG` + `approx_percentile_cont` of `json_get_int(attributes,'duration_ms')` by route | 2527 / 4659 | 22.3 | 2780 / 6268 | 35.1 |
| q3nest nested path + `json_contains` | 2569 / 4102 | 22.0 | 3051 / 3264 | 34.4 |
| count, ts only | 1824 / 2119 | 3.0 | 2257 / 2360 | 8.0 |
| count, `__ingest_ts` only | 2095 / 2450 | 2.8 | 1751 / 2165 | 0.1 |
| count, `project_id = 'p_gamma'` (10 % of rows) | 1869 / 3779 | 6.2 | 1872 / 2517 | 8.3 |
| trace lookup by `trace_id`, no time filter | 1983 / 4610 | 38.0 | 2909 / 6368 | 35.0 |

A 10-minute window gives about the same latency, p50 1.7–2.3 s:

| query, 10-minute window | pre p50 / p95 ms | pre MB | post p50 / p95 ms | post MB |
|---|---|---|---|---|
| q1 | 2096 / 3545 | 3.2 | 2280 / 3277 | 12.0 |
| q1i | 1807 / 1826 | 2.8 | 2193 / 2962 | 10.8 |
| q2 | 1855 / 2632 | 2.0 | 2067 / 2367 | 8.0 |
| q3 | 1728 / 2428 | 4.3 | 2305 / 2739 | 17.9 |

The same queries on a 300k-row table (mid-load) had p50 1.9–2.2 s. Latency is mostly a fixed cost at this scale.

Searches across the whole table (no project filter, 1 h of `ts`, `ORDER BY ts DESC LIMIT 100`; and a
`body LIKE '%…%'` search over all data) take about 3 s warm. Cold, right after compaction, they took 8–10 s.

### 3. JSON functions

The typed functions work, including keys that contain dots (`'error.type'`) and nested paths
(`json_get_str(attributes, 'feature', 'flag')`):
- `json_get_str`, `json_get_int` and `json_contains` work.
- So does `approx_percentile_cont` over an extracted value.

They cost about 0.3–1 s more than the same query on columns only, and they scan the whole `attributes` column for the
window: 13–22 MB before compaction, 35 MB after, against 3–9 MB for queries on columns only. Results return `json`
columns as JSON text (for example `"{\"i\":0}"`), so the client has to parse them.

### 4. `__ingest_ts` pruning

`metrics.files_scanned` is **not** a count of data files. It stayed at about 125–155 whatever the window, while the
table had 57 data files, and it reads 6 after compaction. Use `EXPLAIN`, which is free (0 bytes scanned), and read
`DataSourceExec: … (N files, X MB)`. Planned files before compaction (57 files, 121 MB in all):

| filter | planned files |
|---|---|
| none / `project_id` only | 57 (121 MB) |
| ts, 1 h | 37 (77 MB) |
| `__ingest_ts`, matching 41 min | 37 (78 MB) |
| ts, 10 min | 12 (24 MB) |
| `__ingest_ts`, matching 16 min | 16 (34 MB) |
| ts 10 min **and** `__ingest_ts` 16 min | **5 (11 MB)** |

- **File-level pruning on `ts` works by itself.** Each roll file covers a narrow `ts` range, so the min/max statistics
  prune.
- **Adding `__ingest_ts` cuts the planned files by a further 2–3×.**
- Across days, the day partition on `__ingest_ts` also prunes whole partitions. A single-day spike can't show that.
- After compaction a day is one file. Pruning then depends on row groups, and a 10-minute window scans as much as a
  1-hour one (8–12 MB). At 128 MB per file a busier table keeps several files per day, so `ts` pruning comes back.
- A margin that is too tight loses rows without any error. The first bench runs used `[from − 5 min, to + 15 min]` on
  the backfilled data and got 0 rows.

### 5. Partitioning by `project_id`

- **Not possible.** A Basin Catalog sink has no partition option (`--partitioning` applies only to raw R2 sinks), and the
  table only gets the day partition on `__ingest_ts`.
- **A `project_id` filter prunes no files.** It plans 57 of 57, because every file mixes all projects. Inside files it
  only helps through row-group statistics.
- **A small project's query costs as much as the biggest project's.** The 10 % project's count scanned 6–8 MB, against
  3–8 MB for the 60 % project.

### Cost

- **Per query.** `bytes_scanned` ran from 0.01 to 38 MB, and most queries are under the 10 MB minimum, which bills
  $0.000025. The JSON-heavy queries (35 MB) bill about $0.00009.
- **Monitors.** A monitor running every minute bills at least 14.4 GB a day, about $0.036 a day, which matches the
  plan's estimate.
- **This spike** scanned under 15 GB in all (under $0.04).
- **Storage.** About 57 bytes per row compressed, so 1 M rows a day is about 1.7 GB a month.

### Invalid rows and type quirks

- **The HTTP response counts accepted rows, not stored ones.** Ingest answered `200 {"committed":17}` for a batch of 10
  good and 7 bad rows. Rows that are dropped later don't change that count.
- **Two bad rows were dropped silently:**
  - a missing required `project_id`
  - `ts: "yesterday"`
- **Five bad rows were stored, coerced:**
  - `http_status: "200"` (a string) was stored as 200.
  - `ts` as epoch ms (a number) was accepted. Wrangler's own sample payload uses epoch ms.
  - `ts: "2026-11-28 10:00:00"` (no `T`, no zone) was read as UTC.
  - An unknown column was dropped without an error.
  - `attributes` sent as a JSON *string* was stored double-encoded (`"\"{\\\"a\\\":1}\""`).
- **Basin SQL is less strict than the docs say.**
  - These all ran: `ts > '2026-11-28'`, `ts > '2026-11-28T17:05:00'` (no zone, read as UTC) and
    `http_status = '200'`.
  - `LIMIT 20000` was accepted (the docs say the maximum is 10,000).
  - Timestamps come back as `2026-11-28T19:02:03.968000Z` (microseconds, `Z`).
- **The gated functions all ran over the whole table** at 2 M rows: `COUNT(DISTINCT)` 2.5 s, `median` 9.4 s cold,
  `percentile_cont` 6.8 s cold, and a window function with `QUALIFY` 5.8 s.
- **A count of the whole table** is answered from metadata (0.01–0.3 MB).
- **Compaction runs on its own schedule.** It ran on its own about an hour after the load started. The CLI can't queue
  it (only the dashboard can). Once a table is one file, plans run on one node instead of being distributed, and the
  first queries afterwards are cold (up to 7–11 s).
- **Reaching Basin SQL takes time.** The REST call is slow before any data is read: a query rejected at once still
  takes about 0.6–1.1 s.

## Recommendations for Phases 1 and 2

**Schema (Phase 1)**
- Keep the planned hot columns. Latency doesn't call for more, but JSON filters cost 2–4× the bytes. Add a column for
  any attribute that's filtered often: `severity_number` (int32, so severity ranges are cheap), `status_code`, `name`,
  `kind`, `duration_ns` for spans, plus `host` / `version` if facets need them.
- Validate every row against the schema in the Worker before `send()`, and do it strictly, because Basin won't:
  - `ts` as RFC3339 with `Z`.
  - Integers as numbers.
  - `json` fields as objects, never strings.
  - No unknown keys.
  - Required fields present.
  Count rejects in `ingest_stats`. The `committed` count from ingest tells you nothing about drops.
- Store `body` as a string, with a capped length; `LIKE '%…%'` over a day is about 3 s and about 8 MB per 2 M rows.

**Partitioning and layout**
- Accept one shared table per signal. Partitioning by project isn't available.
- Per-project streams aren't an answer either: an account can have only 20 streams.
- If one tenant comes to dominate the volume, the fallback is a second stream and table just for that tenant, routed by
  ingest.
- Keep the 128 MB compaction target. Don't go higher: one file per day loses `ts` pruning and runs on a single node.
  Consider the 64 MB minimum if typical volume stays under a few GB a day.

**Query compiler (Phase 2)**
- Always emit `project_id = ?`, the `ts` window and an `__ingest_ts` window. The `__ingest_ts` window gave 2–3× fewer
  files and gives day-partition pruning.
- Margin: `__ingest_ts >= ts_from − 10 min` (client clock skew and exporter batching) and
  `__ingest_ts < ts_to + 60 min` (late or retried exports, backfills).
  - The upper margin costs little, because `ts` statistics still prune.
  - When `ts_to` is close to now, leave out the upper bound.
  - Keep the margin as a constant in one place. Too tight a margin drops rows without any error.
- Use `EXPLAIN` (free) in tests and in a debug view to check pruning. Don't use `metrics.files_scanned`.
- Shapes to avoid or cap:
  - Searches with no time window, for example trace lookups (35–38 MB, 2–3 s). Give `/api/traces/:id` a window taken
    from the span the user clicked (± 1 h).
  - Exact percentiles, `median`, `COUNT(DISTINCT)` and window functions. Use `approx_*`.
  - Several JSON extracts in one query.
  - Free-text `LIKE` across more than a day.
- `ORDER BY ts DESC LIMIT 100` costs 0.3–1 s more than an unordered `LIMIT`, and scans 3–5× the bytes. That's still
  fine for the explorer.
- The client must parse `json` columns (they come back as JSON text) and the microsecond timestamps.
- Budget the UI for about 2 s per query and up to about 5 s at p95. Run the histogram and the rows queries in parallel,
  show loading states, and cache facets (the plan already has 5 minutes in D1).
- Show freshness in the UI as "about 1–2 minutes behind". Live tail covers the gap.

**Monitors (Phase 4)**
- End each window at `now − 3 min`: steady-state p95 freshness of 95 s plus a margin. Evaluate from the cron at the
  10 MB minimum, about $0.036 per monitor per day.

**Open**
- Latency from a deployed Worker, nearer the endpoint, should be lower than from a laptop. Measure it in Phase 2.
- How latency grows past a few GB a day: this spike covered 2 M rows in one day partition.
- Compaction timing and cold caches afterwards: check whether its schedule can be shifted, or the post-compaction
  slowdown hidden behind cached results.

## Scripts (`scripts/spike/`)

Settings come from the shell or `.dev.vars`: `CF_ACCOUNT_ID`, `BASIN_SQL_TOKEN`, `SPIKE_INGEST_URL`,
`SPIKE_INGEST_TOKEN`.

```bash
node --experimental-strip-types scripts/spike/load.ts --rows 2000000 --hours 2 --minutes 60
node --experimental-strip-types scripts/spike/fresh.ts --runs 6 [--invalid]
node --experimental-strip-types scripts/spike/bench.ts --from <RFC3339> [--span 60] [--ifrom … --ito …] [--runs 7]
node --experimental-strip-types scripts/spike/q.ts "EXPLAIN SELECT …"
```

The spike's `logs_v1` stream, sink, pipeline and table were deleted in Phase 2a; `scripts/basin-setup.ts` recreated
`logs_v1`, `spans_v1` and `metrics_v1` with Phase 1's schemas in `houston-dev`. `scripts/spike/q.ts` still works for
one-off queries.

## Addendum: from the Worker (Phase 2a)

Measured on 28 Nov 2026 through the query API, from `npm run dev` on a laptop (the Worker runs locally, so this is still a
laptop-to-endpoint round trip, not a deployed Worker), 7 runs each. Data: project "demo" seeded with 50k logs, 5k traces
(28k spans) and 2.7k metric points over 60 minutes, two data files per table, before compaction. "Basin" is the time
inside `basinQuery` (the REST call), "wall" is the whole HTTP request.

| route | wall p50 / p95 ms | Basin p50 ms | MB scanned | rows |
|---|---|---|---|---|
| `POST /api/query` logs, 15 min, `service =` | 1710 / 2655 | 1696 | 0.92 | 100 |
| `POST /api/query` logs, 1 h, `attr.error.type` exists + search | 1840 / 2317 | 1828 | 1.28 | 15 |
| `POST /api/query` spans p95 of `duration_ns` by route, 1 h | 1697 / 1995 | 1689 | 0.35 | 11 |
| `POST /api/query/histogram` logs by severity, 1 h (60 s buckets) | 1736 / 2412 | 1726 | 0.44 | 276 |
| `GET /api/traces/:id`, ± 1 h around the hint | 1835 / 2398 | 1825 | 1.29 | 12 |
| `GET /api/facets/:field`, uncached | 1713 / 2169 | | | |
| `GET /api/facets/:field`, cached in D1 | 4 / 6 | | | |
| `GET /api/services`, 1 h (two queries in parallel) | 2044 / 2919 | 2036 | 1.46 | 6 |

- The Worker adds about 10 ms; everything else is the Basin round trip, which matches the spike's ~2 s fixed cost.
- Every query is far under the 10 MB billing minimum at this size.
- `EXPLAIN` (`scripts/explain.ts`): with two files per table, a 10-minute window 40 minutes back plans 1 of 2 files;
  the rest plan both, as expected while each table is a couple of roll files. Re-run it once the tables have grown.
- Still open: the same numbers from a deployed Worker, which should drop the laptop's network share.
