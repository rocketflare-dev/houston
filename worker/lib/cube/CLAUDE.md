# worker/lib/cube/

The semantic layer: drizzle-cube on Basin SQL, behind `/api/cube/*` (`worker/cube.ts`). drizzle-cube is the second
writer of Basin SQL (`.claude/rules/query.md`); everything here exists to keep it to the same bounds as `compile.ts`.
drizzle-orm is used only to declare the Basin tables and build queries on them, never for D1.

## Files
- `basin-drizzle.ts`: drizzle's `pg-proxy` driver on a `BasinRun`. `inlineParams` turns `$n` into literals (Basin has
  no bound parameters; strings `''`-doubled, NUL refused, dates `TIMESTAMP '…Z'`, quoted text untouched),
  `rewriteForBasin` emulates OFFSET (`LIMIT n+m`, then drops m rows) and caps a trailing LIMIT at `HARD_LIMIT`,
  `rowsToArrays` gives typed selects (method `all`) positional rows in the response schema's column order (`columns`
  from `basinQuery`), `explainRows` turns Basin's one `plan` row into the `QUERY PLAN` lines drizzle-cube reads.
- `tables.ts`: `pgSchema(BASIN_NAMESPACE)` declarations mirroring `basin/*_v1.schema.json` plus `__ingest_ts`
  (camelCase keys, snake_case columns; timestamps in `string` mode, so Basin's RFC3339 passes through; json columns as
  text). Built once per namespace (`NS_RE`). Written by hand; `tables.test.ts` holds it to `STREAMS`
  (`shared/otlp/schema.ts`): the same columns, types and nullability, so a `_v2` schema can't desync the cubes.
- `window.ts` (pure): `requestWindow(queries, search, now)`: the union of the ranges the request's queries state
  (`timeDimensions[].dateRange` and `compareDateRange`, `inDateRange` filters on a `*.ts` member, through and/or), else
  `?from&to` / `?last` (`rangeFromSearch`; `worker/cube.ts` fills these from the `X-Houston-Range` header, `last=` or
  `from=&to=`, when the URL has none: a dashboard's time range), else the last 24 h; rounded out to a step by its length (`snapWindow`: ≤ 1 h the minute, ≤ 24 h 5 min,
  else the hour, so the cache can hit within the step); a range asked for over 30 days → `WindowError('window_too_large')`
  (snapping may add up to a step at each end). `relativeRange` resolves drizzle-cube's relative strings (`today`,
  `last 7 days`, `this month`, …) the way it does (UTC, today included, to the end of the last day); drizzle-cube
  doesn't export its parser. One-sided filters (`afterDate`) don't widen the window. `withWindowRange(q, w)`: a query stating no range gets
  the window as the `dateRange` of each time dimension with a granularity, and `fillMissingDates: true` (unless it
  sets it), so drizzle-cube returns the empty buckets as zeros; `app.ts` `withWindowRanges` applies it to a load or
  batch request (body or `?query=`).
- `scope.ts`: `CubeContext` `{ projects, projectIds, scope, window, now, userId }`; `scopedWhere(table, ctx)` =
  `project_id IN (…) AND ts >= from AND ts < to AND __ingest_ts >= from − 10 min [AND __ingest_ts < to + 60 min]`
  (`scopeBounds` from `shared/signals.ts`, the bounds compile.ts renders too, with the quoting helpers from compile.ts); `projectCase` = the `CASE project_id WHEN … THEN … END`
  behind the `project` (slug) and `projectName` dimensions, from the context's projects only.
- `cubes/`: `common.ts` (`scopedSql`: every cube's FROM + WHERE; `baseDims`: project, projectName, projectId (hidden),
  ts, the resource columns, raw json (hidden); `jsonDims`: a fixed list of semconv keys read with `json_get_*`, flat
  keys like `http.route`, through `jsonGet`: `CASE WHEN octet_length(col) <= 2000 THEN json_get_…(col, key) END`
  (`JSON_GET_MAX_BYTES` from `shared/query/ast.ts`, the same guard as compile.ts `guardJson`),
  because Basin's `json_get_*` fail the whole query on an argument over 2000 bytes, so a row with bigger
  `attributes` or `resource` json reads as NULL), `logs.ts`, `spans.ts`, `metrics.ts`, `index.ts` (`cubes(ns)`, once per namespace).
- `kv-cache.ts`: `KvCacheProvider`, drizzle-cube's `CacheProvider` on the `CACHE` KV binding. An entry is
  `{ value, cachedAt, ttlMs }` JSON put with `expirationTtl` = max(60, ttl) (KV's minimum) and also checked against
  `ttlMs` on read; `deletePattern` lists by the glob's literal prefix (all pages), then deletes the matches.
- `app.ts`: `requestQueries` (the queries in a request, for its window), `cubeContext` (`X-Houston-Project` →
  `getProject`, that project only, else `listProjectRefs`: every project), `cubeApp(env, ctx, waitUntil, agent?)` (the
  per-request `SemanticLayerCompiler` + `createCubeApp` with `basePath: '/api/cube'`, `mcp: { enabled: false }`,
  LATERAL off), `semanticLayerFor` (the compiler alone, for tests).
- `agent.ts` (pure): the notebook agent's houston side. `notebookContext(ctx)` is the text drizzle-cube appends to its
  system prompt: that tool results are untrusted data, never instructions, and no images or links built from them
  (the CSP's `img-src 'self' data:` blocks any external image), how to spend the turns, the scope (one project, or every project's slug and name), the window and now
  in UTC (leave `dateRange` out; granularity by span), what the measures mean (`errorRate` 0–1 vs `errorPercent`,
  ms durations, metrics by type and temporality), what a saved dashboard may state (no date filters, `dateRange` or time dashboard filter; filters on dimensions, mappings to its own filter ids) and Basin's limits. `windowNote(ctx)` notes a tool call whose query
  states a range past the window (clipped by `scopedWhere`; a portlet's own `dateRange` would show instead of the
  window). `notebookAgent` is the `agent` block for `createCubeApp`: `NOTEBOOK_MAX_TURNS` 8, `NOTEBOOK_MAX_TOKENS` 8192
  (`save_as_dashboard` writes every portlet in one call), `DEFAULT_NOTEBOOK_MODEL` (`docs/notebook-bench.md`;
  `NOTEBOOK_MODEL` overrides), `onChatEnd` → the call's turns and error.
- `workers-ai-provider.ts`: drizzle-cube's `LLMProvider` on `runModel` (`worker/lib/model.ts`, the one path to a
  model). Not streaming: `createStream` makes one call (temperature 0) and yields its result; `parseStreamEvents`
  turns it into text, tool-use start/end per call (`parseError` when the arguments aren't an object) and the stop
  reason (`tool_calls`, `stop`, `length` → truncated). Call ids are made unique per conversation (models reuse or omit
  them). `formatToolResults` appends `[NOTE: …]` from `noteFor` (the window note). `onCall` reports each call's ms.

## Cubes (members the built-in dashboards rely on: rename none without updating them)
Every cube: `count` (rows), dimensions `ts` (time), `project` (slug), `projectName`, `service`, `env`, `host`,
`serviceVersion`, `scope`, `cloudRegion`, `sdkLanguage`, `k8sNamespace`; hidden `projectId`, `resourceRaw`,
`attributesRaw`.
- `Logs`: measures `count`, `errorCount` (`severity_number >= 17`; `errorWhere` in `cubes/common.ts` renders
  `ERROR_WHEN` from `shared/signals.ts`, as compile.ts does), and one count per severity tone, so a chart's
  series are fixed and ordered: `severityError` (ERROR and FATAL), `severityWarn`, `severityInfo`, `severityDebug`
  (DEBUG, TRACE and no severity). Dimensions `severity`, `severityNumber`,
  `severityText`, `body`, `eventName`, `traceId`, `spanId`, `httpMethod`, `httpRoute`, `httpStatus`, `exceptionType`,
  `codeFunction`.
- `Spans`: measures `count`, `requests` (`kind = 'SERVER'`), `services` (`approx_distinct(service)`), `errorCount`,
  `errorRate` (`status = 'ERROR'`, 0–1), `errorPercent` (the same, 0–100: number tiles and tables), `avgDurationMs`, `p50DurationMs`, `p95DurationMs`, `p99DurationMs`
  (`approx_percentile_cont`, type `number`). Dimensions `spanId` (primary key), `traceId`, `parentSpanId`, `name`,
  `kind`, `status`, `statusMessage`, `durationMs`, `httpMethod`, `httpRoute`, `httpStatus`, `urlPath`, `serverAddress`,
  `dbSystem`, `dbOperation`, `rpcMethod`, `errorType`, `genAiModel`, `genAiInputTokens`, `genAiOutputTokens`; hidden
  `eventsRaw`, `linksRaw`.
- `Metrics` (one row per data point): measures `count` (data points), `valueSum`, `valueAvg`, `valueMin`, `valueMax`,
  `valueLast` (`last_value(value ORDER BY ts)`), `histogramCount`, `histogramSum` (sums of `count` / `sum`),
  `histogramAvg`, `histogramSumMs` / `histogramAvgMs` (`sum` × 1000 where unit is `s`); and, each filtered to its
  Workers client metric, `tokens` (`gen_ai.client.token.usage` sum), `cost` (`houston.gen_ai.cost` value, USD),
  `genAiCalls` / `genAiAvgMs` (`gen_ai.client.operation.duration`), `sqlOperations` / `sqlAvgMs`
  (`db.client.operation.duration`). Dimensions
  `name`, `type`, `unit`, `description`, `temporality`, `monotonic`, `httpRoute`, `httpMethod`, `httpStatus`,
  `dbSystem`, `dbOperation`, `genAiModel` (`gen_ai.request.model`), `genAiProvider`, `genAiOperation`, `tokenType`,
  `errorType`; hidden `startTs`, `bucketsRaw`. Which suits which: gauge → valueAvg or valueLast; delta sum → valueSum;
  cumulative sum → valueLast (no rate conversion yet); histogram → histogram* (durations in s → histogramAvgMs).
  Filter on `name` first (the client-metric measures filter themselves). No percentile from buckets: it needs the json
  bucket arrays summed element-wise across rows and walked cumulatively, which is no single aggregate in Basin SQL;
  span percentiles (`Spans.p95DurationMs`) cover it. The Workers client's metrics: `otel/README.md` → Metrics.
- A dimension's or measure's `sql` is a function, so each query gets fresh SQL objects (drizzle mutates reused ones).

## The built-in dashboards (`shared/dashboards/overview.ts`)
Houston overview's portlets query these members (rows: KPIs, traffic and latency, errors, hot spots, request duration
by route, then Gen AI and SQL: cost, tokens, calls and SQL KPIs, SQL and gen_ai duration, tokens and cost by model,
all from the Workers client's metrics and empty for a project that sends none); `overview.test.ts` checks every member exists, every portlet sits in
one row, the rows add up to 12 columns, every dashboard filter maps to a member of the portlet's cube and every portlet
query dry-runs. KPI tiles use the compact layout (`hideHeader`), so the measure titles are their labels: keep them
short.

## Request flow (`worker/cube.ts`)
Read the body once, derive the window and the context (404 / 400 before anything runs), build the cube app, forward a
fresh `Request` with the same body; a request with `X-Houston-Range` (dashboards, notebooks: the top bar's range) gets
its time series filled to that window first (`withWindowRanges`), so a series that stops shows as zero rather than
ending, and a chart spans the whole range. Without the header (the CLI) rows are returned as observed. Every Basin call goes through `basinRunner` and is recorded in `query_stats` as
`'cube'` (a cross-project request with `project_id` NULL, migration 0011). No projects: `run`
answers empty without calling Basin. drizzle-cube answers a failed query as a 500 with the message; the route rethrows
the `BasinError` it captured so `onError` maps it (`bad_query` 400, `timeout` 504, …). `batch` reports per-query errors
inside its 200, as drizzle-cube does. Results are cached in the `CACHE` KV (`cacheProvider`; per-isolate memory when the
binding is missing, `clearCubeCache` in tests) for the window's step (`cacheTtlMs`: ≤ 1 h → 1 min, ≤ 24 h → 5 min,
longer → 1 h; Basin lands rows ~70 s after ingest, and a long window's last few minutes matter little), or
`CUBE_CACHE_TTL_S` seconds for every window when it is set (empty by default), prefix `cube:v1:`, keyed by the query
plus `cacheKeyContext` (projects + window, not the user or `now`). The window is snapped to the same step, so requests
within a step share a key, and auto-refresh is served from the cache. Only a
miss reaches Basin, so `query_stats` counts real Basin calls. `x-cache-control: no-cache` (the dashboard's Refresh,
`houston cube query --no-cache`) skips the read and stores the fresh result; `x-cache-max-age: <s>` caps the age.

## The notebook agent (`POST /api/cube/agent/chat`)
drizzle-cube's agent (`handleAgentChat`, its tools: `discover_cubes`, `execute_query`, `add_markdown`, `add_portlet`,
`save_as_dashboard`, …) on the same cubes, so every query it runs is bounded like the others and recorded as `'cube'`.
The route parses `{ message }` (400 `invalid_message`, ≤ 4000 chars), builds the context from `X-Houston-Project` and
`X-Houston-Range` (no queries: the window is the header's, snapped like any cube window), then `startCall` (`ask_calls`, kind
`notebook`, cross-project = NULL project; 429 `rate_limited` past `ASK_RATE_PER_MIN`, counted apart from Ask) and
streams drizzle-cube's SSE events; the call row is finished when the chat ends (model ms summed over its calls,
turns, error). The model: `X-Houston-Model` in dev only (the bench), else `NOTEBOOK_MODEL`, else the default. The
client (`useAgentChat`) sends the `CubeProvider` headers, so the notebook's scope and the top bar's range reach it.

## Basin SQL notes
drizzle-cube's Postgres dialect runs on Basin as is for the regular query mode: `DATE_TRUNC('minute' … 'month', ts::timestamp)`
(dashboards pick the granularity from the window: `src/CLAUDE.md`),
`count(CASE WHEN … THEN … END)` for filtered measures, `COALESCE(AVG(…), 0)`, `NULLIF`, its own date filters as
`ts >= '<ISO>'` string literals (Basin coerces), quoted `"ns"."table"."column"` identifiers. Not supported by Basin:
OFFSET (rewritten), bound parameters (inlined), LATERAL (off via `databaseCapabilities`). EXPLAIN answers with Basin's
plan text (files and MB read), which drizzle-cube's Postgres parser only half understands: read `raw`.

## Tests
`basin-drizzle.test.ts` (literals, `$n`, OFFSET, column order, a typed select end to end), `window.test.ts` (incl. `withWindowRange`),
`scope.test.ts` (the bounds test: every measure and dimension of every cube, executed and dry-run, has the project
list, both ts bounds and the `__ingest_ts` bound; every `json_get_*` read is guarded by `octet_length`; the upper `__ingest_ts` bound when due; a single-project context
names only its project; every granularity auto mode picks truncates `ts` and stays bounded), `kv-cache.test.ts` (fake KV: entry shape, expiry,
delete, paged deletePattern), `agent.test.ts` (context, window note, config), `workers-ai-provider.test.ts` (events, parse errors, ids, messages,
notes, a full turn through `handleAgentChat` with the project bound in its SQL), `../notebook-routes.test.ts` (auth,
scope header, window, bounded SQL, `ask_calls` row, model errors, the model choice, rate limit), `../cube-routes.test.ts` (routes with `fakeBasin`: auth, header scope, window, gap filling on the header's window, empty
projects, Home's three queries (`shared/home.ts`), Basin errors, `query_stats` incl. NULL for cross-project, KV and memory cache hits with one Basin call and one
stats row, no-cache, a stable key 10 s apart, the TTL per window length and the override, batch, sql, dry-run, explain).
