# worker/lib/query/

`compile.ts`: one of the two Basin SQL writers (the other is drizzle-cube through `worker/lib/cube/`, which shares
`INGEST_MARGIN`, `NS_RE` and the quoting helpers from here). Input is a validated AST (`shared/query/ast.ts`) plus a
`Ctx` (`{ projectId, now, namespace }`); output is `{ sql, from, to }`. Rules it upholds: `.claude/rules/query.md`.
`compile.ts` imports `ast.ts` with the `.ts` extension because `scripts/explain.ts` loads it under node.

## Shapes
- `compileQuery`: rows (every column but `project_id`, json columns parsed by `basinQuery`) or, with `agg`, an
  aggregate table over up to 3 `groupBy`s.
- `compileHistogram`: `date_bin` buckets from `BUCKETS` (≤ ~60 per window, `pickBucket`), series = `groupBy[0]`. A
  series field outside `LOW_CARDINALITY` (severity, status, kind, type, http_method, temporality) gets a top-
  `TOP_SERIES` (8, by rows) CTE joined back, rows outside it summed as `other: true`, so the LIMIT never drops buckets;
  it costs a second scan and the response says `topN`.
- `compileFacet` (top `FACET_LIMIT` 20), `compileTrace` (± `TRACE_WINDOW_MS` 1 h around a hint, or, given the root
  span's duration, `[root ts − 2 min, root end + 5 min)` (`TRACE_ROOT_PAD`, duration ≤ 24 h); ≤ 5000 spans),
  `compileTraceErrors` (≤ 200 trace ids; the window is the listed roots' span, earliest root ts to latest root end,
  + `TRACE_ERRORS_PAD_MS` 5 min: the ones with an ERROR span), `compileServices` (spans RED +
  log counts, two queries run together, ≤ 200 services).
- `filterClauses` is exported for the matcher parity test.

## Semantics
- A json field (`attr.` / `res.`) is extracted by the filter value's type: `json_get_str|float|bool`; grouping and
  facets use `json_as_text`; `exists` uses `json_contains`. Every read goes through `guardJson`:
  `CASE WHEN octet_length(col) <= 2000 THEN … END` (`JSON_GET_MAX_BYTES`, `shared/query/ast.ts`), because Basin fails
  the whole query on a json argument over 2000 bytes; an oversized column reads as absent (`exists` is
  `COALESCE(…, FALSE)`, like a missing document), and the matcher agrees (fixtures `big attr …`).
- `neq` / `not_in` match absent fields (`IS NULL OR …`); `contains` is case-insensitive; timestamps compare as
  `TIMESTAMP '…Z'`.
- Aggs: count, count_distinct (`approx_distinct`), avg/min/max/sum, p50/p90/p95/p99 (`approx_percentile_cont`),
  error_ratio (logs `severity_number ≥ 17`, spans `status = 'ERROR'`).
- Every `WHERE` starts from `scope()`: `project_id`, `ts` in `[from, to)`, `__ingest_ts` margin (`INGEST_MARGIN`).

## Callers
`worker/query.ts` (`run()` records `query_stats`, maps `BasinError` / `CompileError`), `worker/monitors.ts` and
`worker/lib/monitors/run.ts`, `worker/lib/ask/context.ts`. Routes (session, `?project=` on each):
`POST /api/query`, `POST /api/query/histogram`, `GET /api/traces/:traceId?ts=[&dur=]` (`dur`: the root's ms, needs `ts`; bad → 400 `invalid_duration`),
`POST /api/traces/errors` `{ traceIds, from, to }` (from/to: the roots' span), `GET /api/facets/:field?signal=&window=` (D1 `facet_cache`, 5 min per project + signal + field
+ window), `GET /api/services?window=` (≤ 7d), `GET|POST /api/saved-queries`, `PATCH|DELETE /api/saved-queries/:id`
(per project, shared by everyone).

## Basin client (`worker/lib/basin.ts`)
`basinQuery(basinConfig(env), sql, { json })` → `{ rows, columns, ms, bytesScanned, filesScanned }` (`columns`: the
response schema's order); 20 s timeout; errors are `BasinError` kinds (`not_configured` 503,
`bad_query` 400, `unauthorized` / `unavailable` 502, `timeout` 504); json columns parsed, µs timestamps trimmed to ms.
`basinConfig` is null (→ `not_configured`) without `CF_ACCOUNT_ID`, `BASIN_SQL_TOKEN` or `BASIN_BUCKET`.

## Testing
`compile.test.ts` asserts the clauses each shape emits (project, windows, quoting, limits) and runs the shared matcher
fixtures through the compiled `filterClauses` on SQLite with Basin's json functions modelled. Route behaviour is in
`worker/lib/query-routes.test.ts` with `fakeBasin`. Against real Basin: `scripts/explain.ts` (pruning) and
`scripts/match-parity.ts`.
