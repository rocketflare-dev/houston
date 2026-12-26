---
paths:
  - worker/lib/query/**
  - worker/lib/cube/**
  - worker/cube.ts
  - worker/lib/basin.ts
  - worker/query.ts
  - worker/db.ts
  - worker/lib/db-queries.ts
  - worker/llm.ts
  - worker/lib/llm-usage.ts
  - worker/lib/monitors/measure.ts
  - worker/lib/facets.ts
  - worker/lib/ask/**
  - shared/query/**
  - scripts/explain.ts
  - scripts/match-parity.ts
---

# Query Patterns (Basin SQL)

Measurements behind these rules: `docs/basin-spike.md`. Subsystem guides: `shared/query/CLAUDE.md` (the AST),
`worker/lib/query/CLAUDE.md` (the compiler).

## Two SQL writers
- `worker/lib/query/compile.ts` writes Basin SQL for the query pages, monitors, Ask and the CLI's searches: they build
  an AST (`querySchema`, `shared/query/ast.ts`) and ask the compiler. Request bodies are ASTs, never SQL; the model in
  Ask fills a tool call that becomes an AST.
  `insights.ts` beside it holds the fixed queries of the Database and AI pages (joins, window functions, grouping sets), from the same helpers and
  with the same bounds on every table reference.
- drizzle-cube, through `worker/lib/cube/` only, is the second writer: the `/api/cube/*` routes take cube queries
  (JSON, never SQL), and the cubes' `sql()` WHERE is `scopedWhere` (`worker/lib/cube/scope.ts`), the same three bounds
  compile.ts `scope()` puts on its own: both render `scopeBounds` (`shared/signals.ts`, with `INGEST_MARGIN`).
  `worker/lib/cube/scope.test.ts` (the bounds test) runs every measure and dimension of every cube, executed and
  dry-run, and fails if one lacks a bound. A new cube or member is covered
  by it automatically; a new query mode (funnel, flow, retention) gets a case there. drizzle-orm is only this query
  builder: D1 stays on plain prepared statements.
- `basinRunner(env, waitUntil)(sql, { kind, projectId, json? })` (`worker/lib/basin.ts`) is how every caller runs
  Basin SQL: it owns the config, books a `query_stats` row for each success and failure (not `not_configured`) and logs
  a failed stats write; underneath it, `basinQuery` is the only caller of the Basin SQL API. `basinNamespace(env)` is
  the namespace (default `houston`).
- What an error is per signal (`ERROR_WHEN`: logs `severity_number >= 17`, spans `status = 'ERROR'`, metrics none)
  lives in `shared/signals.ts` as a filter: compile.ts renders it (`error_ratio`, services, trace errors), the cubes
  through `errorWhere` (`cubes/common.ts`), the SPA and CLI match it in memory (`isError`) or link with it.

## Every query is bounded
- `project_id = <the request's project>`: from `?project=` via middleware, never from the AST or a body. All projects
  share one table per signal (the sink can't partition by project), so a missing filter leaks other projects' rows.
  Cube queries use `project_id IN (<projects>)`: the `X-Houston-Project` project, or every project in D1. So do the queries of
  `insights.ts` for `?project=*` (`ProjectsCtx`, `scopeProjects`; the ids from D1, none is no query): there every group, window and join
  on a trace goes by `project_id` too. Every other compile function takes one project (`Ctx`): keep it so.
- A `ts` window: AST ranges are ≤ 30 days; facets, services, database statements and model calls look back ≤ 7 days; a trace lookup is ± 1 h
  (`TRACE_WINDOW_MS`) around a time hint, or the root span's minutes (2 min before it to 5 min past its end) when the
  link knows them; the trace-errors lookup covers the listed roots plus 5 min; a cube request's window is what its
  queries state, else 24 h, ≤ 30 days (`worker/lib/cube/window.ts`), snapped out to a step by length (1 min / 5 min /
  1 h), which is also its cache TTL. No unwindowed searches.
- The `__ingest_ts` window `[from − 10 min, to + 60 min)` (`INGEST_MARGIN`, the one constant; the upper bound is left
  out when it would be in the future). Rows land in ingest order, so this is what lets Basin prune files. Too tight
  returns nothing, silently: don't tighten it without measuring.
- A `LIMIT` capped at `HARD_LIMIT` (Basin's own cap is 10,000 rows; `rewriteForBasin` caps a cube query's).

## JSON reads
Basin's `json_get_*`, `json_as_text` and `json_contains` fail the whole query when a document is over 2000 bytes
(`JSON_GET_MAX_BYTES`). Every read in both writers is `CASE WHEN octet_length(col) <= 2000 THEN … END`
(`guardJson` in compile.ts, `jsonGet` in `cube/cubes/common.ts`), so an oversized `attributes` / `resource` reads as
absent; the tail's matcher does the same. Never write an unguarded json function.

## Quoting
Identifiers are always double-quoted (`ident`: metric columns are named `type`, `value`, `count`, `sum`, `min`,
`max`); strings `'…'` with `''` doubling and no NUL (`str`); numbers must be finite (`num`); timestamps
`TIMESTAMP '<RFC3339>Z'` (`ts`); the namespace must match `NS_RE`. Never build SQL by string concatenation outside
these helpers. drizzle quotes the cubes' identifiers, and `inlineParams` (`worker/lib/cube/basin-drizzle.ts`) turns its
`$n` parameters into literals the same way (Basin takes no bound parameters).

## Cost
- A query costs its scan: bytes and files are recorded per query in `query_stats` (by `basinRunner`, in `waitUntil`)
  with a `QueryKind`. Add a kind for a new caller.
- Latency is mostly a fixed round trip: ~2 s p50 and up to ~5 s p95 from Basin (spike), ~1.7–2 s p50 / 2.5–3 s p95
  through the Worker (spike addendum). Run independent queries in parallel (rows and histogram), never in series.
- Prefer `approx_distinct` / `approx_percentile_cont`; high-cardinality histogram series get a top-N CTE (a second
  scan). Facets are cached in D1 (`facet_cache`, 5 min) by `worker/lib/facets.ts`,
  which also merges concurrent misses for one key within an isolate.
- `metrics.files_scanned` doesn't count data files. Check pruning with `EXPLAIN` (free; shows files and MB):
  `scripts/explain.ts` compares each compiled query's plan with the project filter alone. Run it after changing
  `where`/`scope` or the margin.

## Freshness
Rows are visible ~70 s p50 / ~95 s p95 after ingest (60 s roll). Charts shade the last `SEARCH_LAG_MS` (2 min,
`shared/freshness.ts`) as still arriving; monitor windows end at `now − EVAL_LAG_MS` (3 min, the search lag plus a
minute); the CLI says search lags 1–2 min; the live tail exists because of this.

## Matcher parity
`shared/query/match.ts` evaluates the same AST in memory for the tail and must agree with the compiled SQL. A new op,
field kind or json extraction rule needs a fixture in `shared/query/match.fixtures.ts`: it runs in `match.test.ts`, in
`compile.test.ts` (the compiled `filterClauses` on SQLite with Basin's functions modelled) and against Basin itself
with `scripts/match-parity.ts`.
