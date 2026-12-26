# worker/lib/query/

`compile.ts`: one of the two Basin SQL writers (the other is drizzle-cube through `worker/lib/cube/`, which shares
`NS_RE` and the quoting helpers from here, and the bounds and error rules from `shared/signals.ts`). Input is a validated AST (`shared/query/ast.ts`) plus a
`Ctx` (`{ projectId, now, namespace }`); output is `{ sql, from, to }`. Rules it upholds: `.claude/rules/query.md`.
`compile.ts` imports `ast.ts` with the `.ts` extension because `scripts/explain.ts` loads it under node.

## Shapes
- `compileQuery`: rows (every column but `project_id`, json columns parsed by `basinQuery`) or, with `agg`, an
  aggregate table over up to 3 `groupBy`s.
- `compileHistogram`: `date_bin` buckets from `BUCKETS` (≤ ~60 per window, `pickBucket`), series = `groupBy[0]`. A
  series field outside `LOW_CARDINALITY` (severity, status, kind, type, http_method, temporality) gets a top-
  `TOP_SERIES` (8, by rows) CTE joined back, rows outside it summed as `other: true`, so the LIMIT never drops buckets;
  it costs a second scan and the response says `topN`.
- `compileSeries` (a monitor's chart, `worker/lib/monitors/measure.ts`): the evaluator's query (agg, one groupBy, order,
  limit) as a CTE, its groups joined back (`IS NOT DISTINCT FROM`, so the absent group too) and charted per bucket of
  the monitor's window over the range, buckets aligned to the range start; ungrouped, one series and no CTE.
- `compileFacet` (top `FACET_LIMIT` 20), `compileTrace` (± `TRACE_WINDOW_MS` 1 h around a hint, or, given the root
  span's duration, `[root ts − 2 min, root end + 5 min)` (`TRACE_ROOT_PAD`, duration ≤ 24 h); ≤ 5000 spans),
  `compileTraceErrors` (≤ 200 trace ids; the window is the listed roots' span, earliest root ts to latest root end,
  + `TRACE_ERRORS_PAD_MS` 5 min: the ones with an ERROR span), `compileServices` (spans RED +
  log counts, two queries run together, ≤ 200 services).
- `compileEvents` (`EVENTS_LIMIT` 200): per event name (logs with an `event_name`), count, errors, services, last seen.
- `filterClauses` is exported for the matcher parity test.

## insights.ts
`compileDbQueries(range, ctx)`: the Database page's five queries, run together: `statements` (per statement; window
functions give a call's place among its trace's statements), `repeats` (per statement and trace, then per statement),
`callers` (statement × entry path, a LEFT JOIN on `trace_id`), `totals`, `series` (`pickBucket`). Not from an AST, but only with
compile.ts's helpers; `from()` there is the one way it names a table, so both sides of the join carry the three bounds.
- A statement: `db.system.name` / `db.system` and not the `transaction` wrapper (it contains its statements), or an oversized CLIENT span
  named with an SQL verb. Its key `k` is `h:<hash>`, `t:<md5 of the text>` or `n:<span name>`; `../db-queries.ts` turns
  those into ids. The first three queries keep the 1,000 keys (5,000 pairs) with the most time.
- Both functions take a `ProjectsCtx` (`projectIds`, D1's) where the rest of `compile.ts` takes one project; none is a `CompileError`. One project's SQL has
  no trace of the others' (a test). Over several, `project_id` (`perProject`) is in every group, window and trace join (`sameTrace`), and
  a LIMIT cuts by `place`: a group's best rank by any signal the lists sort by or the candidates read, in its project and among
  all, so a slow statement that rarely runs stays. `groups` is how many its project has. `statements` then has the repeats
  too (`REPEATS`; `repeats` is null), and `totals` a row per project and one of all (null).
- Entry path: the root span unless it's CLIENT or PRODUCER, else the first SERVER / CONSUMER span, else that root (a CLIENT one only when it is
  HTTP); plus `http_route` when the name lacks it. Searched from `ENTRY_LEAD_MS` (5 min) before the window.
- A picked span is one text (`REF`: trace id, span id, ts) through `last_value(… ORDER BY …)`.

`compileLlmUsage(range, ctx)`: the AI page's three queries (what counts as a call, `CALL_OPS`, is in `shared/llm-usage.ts`): `usage` (every grouping in one scan with GROUPING SETS,
told apart by `llmSetOf(g, many)`: total, model, path, service, row (over several projects also project and its models), and each split again by `billed`, which is what sets the
price), `series` (bucket × provider × model × billed) and `unreadable`.
- A model call: `gen_ai.operation.name` is chat, text_completion, generate_content or embeddings; or it is rerank,
  retrieval or absent and there is a request model. invoke_agent, invoke_workflow, create_agent and execute_tool hold calls
  and aren't any.
- A call recorded twice (an SDK's span around a gateway's) counts once, as the inner one: a span is dropped when a counted
  span with the same model is its direct child. A different model (a rerank holding an embedding call) or a span in
  between keeps both.
- Cached tokens are split off per row (`uncachedSql`, the same rule as `splitTokens` in `otel/src/pricing.ts`, tested on
  the same cases) before any sum. Older names are read too: `gen_ai.system`, `prompt_tokens`, `completion_tokens`,
  `cache_read_input_tokens`, `cache_creation_input_tokens`.
- `json_as_text` gives a string finish reason bare and a list as its JSON (`["length"]`): `truncatedSql` takes both.

## Semantics
- A json field (`attr.` / `res.`) is extracted by the filter value's type: `json_get_str|float|bool`; grouping and
  facets use `json_as_text`; `exists` uses `json_contains`. Every read goes through `guardJson`:
  `CASE WHEN octet_length(col) <= 2000 THEN … END` (`JSON_GET_MAX_BYTES`, `shared/query/ast.ts`), because Basin fails
  the whole query on a json argument over 2000 bytes; an oversized column reads as absent (`exists` is
  `COALESCE(…, FALSE)`, like a missing document), and the matcher agrees (fixtures `big attr …`).
- `neq` / `not_in` match absent fields (`IS NULL OR …`); `contains` is case-insensitive; timestamps compare as
  `TIMESTAMP '…Z'`.
- Aggs: count, count_distinct (`approx_distinct`), avg/min/max/sum, p50/p90/p95/p99 (`approx_percentile_cont`),
  error_ratio (`ERROR_WHEN`, `shared/signals.ts`: logs `severity_number ≥ 17`, spans `status = 'ERROR'`; also the
  services error counts and the trace-errors lookup).
- Every `WHERE` starts from `scope()`: `scopeBounds` (`shared/signals.ts`) rendered: `project_id = …`, `ts` in
  `[from, to)`, the `__ingest_ts` margin (`INGEST_MARGIN`, re-exported here).

## Callers
`worker/db.ts` and `worker/llm.ts` (insights.ts), `worker/query.ts` (`run()` through `basinRunner`; `onError` maps `BasinError` / `CompileError`),
`worker/lib/monitors/measure.ts` (the cron, Test now and the monitor charts), `worker/lib/facets.ts` (the `/facets`
route and Ask's hints), `worker/lib/ask/context.ts`. Routes (session, `?project=` on each):
`POST /api/query`, `POST /api/query/histogram`, `GET /api/traces/:traceId?ts=[&dur=]` (`dur`: the root's ms, needs `ts`; bad → 400 `invalid_duration`),
`POST /api/traces/errors` `{ traceIds, from, to }` (from/to: the roots' span), `GET /api/facets/:field?signal=&window=` (`worker/lib/facets.ts` `topValues`: D1 `facet_cache`, 5 min per project +
signal + field + window; concurrent misses for one key in an isolate share one Basin run; a Basin error is the
route's error and nothing is cached), `GET /api/services?window=` (≤ 7d), `GET /api/events?last=|from=&to=` (default 24 h, ≤ 30 d, else 400 `invalid_window`; kind `event_names`), `GET|POST /api/saved-queries`, `PATCH|DELETE /api/saved-queries/:id`
(per project, shared by everyone).

## Basin client (`worker/lib/basin.ts`)
`basinRunner(env, waitUntil)` → `(sql, { kind, projectId, json? })` is what every caller uses: config from `env`, a
`query_stats` row per query in `waitUntil` (success with bytes, files and rows; failure with its kind; nothing for
`not_configured`; projectId null = a cross-project cube query), a failed stats write logged. `basinNamespace(env)` is
`BASIN_NAMESPACE` or `houston`. Underneath, `basinQuery(cfg, sql, { json })` → `{ rows, columns, ms, bytesScanned,
filesScanned }` (`columns`: the response schema's order); 20 s timeout; errors are `BasinError` kinds
(`not_configured` 503, `bad_query` 400, `unauthorized` / `unavailable` 502, `timeout` 504); json columns parsed, µs
timestamps trimmed to ms. `basinConfig` is null (→ `not_configured`) without `CF_ACCOUNT_ID`, `BASIN_SQL_TOKEN` or
`BASIN_BUCKET`. Response bodies: `shared/query/responses.ts`.

## Testing
`basin.test.ts` covers the client and the runner's recording rules. `compile.test.ts` asserts the clauses each shape emits (project, windows, quoting, limits) and runs the shared matcher
fixtures through the compiled `filterClauses` on SQLite with Basin's json functions modelled. `insights.test.ts` checks the bounds of every table reference and that every json read is guarded. Route behaviour is in
`worker/lib/query-routes.test.ts` with `fakeBasin`. Against real Basin: `scripts/explain.ts` (pruning) and
`scripts/match-parity.ts`.
