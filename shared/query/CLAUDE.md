# shared/query/

The query model shared by the Worker, the SPA and the CLI: the AST, field rules, URL state, the CLI filter syntax and
the in-memory matcher. SQL is written elsewhere (`worker/lib/query/`); rules in `.claude/rules/query.md`.

## The AST (`ast.ts`, zod `querySchema`)
`{ signal: logs|spans|metrics, timeRange: {from, to} (epoch ms) | {last: '15m'}, filters: [{field, op, value}],
search?, groupBy? (≤ 3), agg? {fn, field?}, orderBy?, limit (≤ 1000, default 100) }`, windows ≤ 30 days.
- Fields: stream columns (`COLUMNS`, from the stream schemas, minus json and `project_id`) or `attr.<key>` /
  `res.<key>` (`KEY_RE`). `parseField` → `FieldRef` (column with a `Kind`, or json column + key).
- Keys ingest promotes (`shared/otlp/semconv.ts`, the same list flatten uses) are rewritten to their column when parsed
  (`attr.http.route` → `http_route`, `res.service.name` → `service`; in filters, groupBy, agg, orderBy, facets), only
  where the signal has the column (metrics keep `attr.http.*`). Attribute `deployment.environment*` isn't aliased (it
  only fills `env` when the resource has none). `canonicalField` gives the canonical name.
- Ops: eq, neq, in, not_in, contains (case-insensitive), starts_with, gt/gte/lt/lte, exists (value false = absent);
  `OPS_FOR` per kind. neq / not_in match absent fields.
- Aggs (`AGG_FNS`): count, count_distinct, avg/min/max/sum, p50/p90/p95/p99, error_ratio. `search` is a substring of
  `body` (logs) or `name` (spans, metrics): `SEARCH_COLUMN`.

## Other files
- `fields.ts`: the field picker (columns, then `attr.`/`res.` keys seen in the rows), `fieldKind`, `opsFor`,
  `facetWindow` (1h / 24h / 7d), `aggFields`.
- `url.ts`: page state ↔ query string, so a search is shareable and back/forward replays it. `project`, `signal`
  (default per page), `last` or `from`+`to` (epoch ms), repeated `f=field~op~<JSON value>`, `q` (free text),
  `agg=fn[:field]`, `by=a,b`, `all=1` (Traces: every span, not only roots). Trace pages use
  `?project=&ts=<hint ms>&span=<id>[&dur=<root ms>]` (`traceHref` / `parseTraceSearch`: `dur` only from a root span,
  then the lookup searches the root's minutes; `rootsWindow`: the span a page of roots covers, for the errors lookup); Services `?window=`; the Tail only `project`, `signal`, `f`, `q`. Anything that
  doesn't parse is dropped, never thrown. Also the queries built from state (`rowsQuery`, `aggQuery`,
  `histogramQuery`), filter helpers, `parseValueInput` (the typed value box), `tailHref` / `explorerHref` (the Explorer lives at
  `EXPLORER_PATH`, `/explorer`; `legacyExplorerRedirect` maps an old `/?<state>` link there, keeping only `EXPLORER_KEYS`).
- `range.ts`: the app-wide range: `rangeFromSearch` / `withRange` (URL ⇄ range, null when none), `pickRange` (the
  URL's range wins and is remembered; without one, the remembered range is filled in), `parseStoredRange` /
  `storeRange` (`{v:1, range}`; anything else gives `DEFAULT_RANGE`), `servicesWindow` (relative only, ≤ 7d),
  `snapWindow` (rounded out to its step by length, `windowStepMs`: ≤ 1 h the minute, ≤ 24 h 5 min, else the hour; the
  cube window, whose cache TTL is that step, `snappedStepMs`) and `rangeHint` (that window as ISO strings: a
  dashboard's `dateRangeHint`).
- `cli-filters.ts`: the CLI's `field<op>value` syntax ↔ filters (`.claude/rules/cli.md`); `CliSyntaxError`, what any
  shared code that reads arguments throws on bad input.
- `cli-query.ts`: a query command's arguments → its request (`stateFrom`, `rowsFrom`, `aggFrom`, `histogramFrom`,
  `eventArgs`, `traceParams`, `traceErrorsBody`, `savedQuery`, `savedPatch`, `askBody`, `windowParams`; `checked` runs
  the AST's checks first) and what it keeps of the rows (`fieldValue`, `pickRows`, `findSaved`).
- `match.ts`: the AST's filters and search on one flattened row, for the live tail, with the compiler's semantics: SQL
  nulls; json values typed as Basin extracts them (numeric strings and inf/nan read as numbers, NaN sorts highest,
  "true"/"false" as booleans); a json column over `JSON_GET_MAX_BYTES` (2000, its JSON text in UTF-8) reads as absent,
  as the compiler's guarded reads do; code-point string order; timestamps by instant.
- `match.fixtures.ts`: the parity fixtures (below).
- `responses.ts`: the success bodies of the query and monitor routes (`RowsResponse`, `HistogramResponse`,
  `TraceResponse`, `TraceErrorsResponse`, `FacetsResponse`, `ServicesResponse`, `MonitorSeriesResponse`,
  `MonitorTestResponse`; `QueryMeta` = ms, bytesScanned, from, to). The Worker checks its `c.json` against them
  (`satisfies`); the SPA and the CLI import them rather than declaring their own.
- Beside this folder, `shared/signals.ts`: per-signal facts every reader agrees on: `ERROR_WHEN` (the error rule as a
  filter; `isError` matches a row with it), `INGEST_MARGIN` and `scopeBounds(projectIds, window, now)` (the bounds both
  SQL writers render).

- Beside this folder, `shared/events.ts`: the Events page's links (`eventsHref`), `eventState` (one event as Explorer
  state), `breakdownFields` and `identityFields` (`user.id`, `session.id`: the unique counts).

## Invariants
- The AST is the contract between the UI, the CLI, Ask, monitors and the compiler. A new field rule or op goes here
  first, then the compiler, the matcher, `fields.ts` and the CLI syntax, with tests on each.
- Matcher ≡ SQL: a new op or value rule gets a fixture in `match.fixtures.ts`, which runs in `match.test.ts`,
  `worker/lib/query/compile.test.ts` and `scripts/match-parity.ts` (Basin itself).
- Pure: no fetch, no DOM, no Worker APIs; imports end in `.ts`.

## Tests
`match.test.ts`, `url.test.ts`, `range.test.ts`, `fields.test.ts`, `cli-filters.test.ts`, `cli-query.test.ts`; the AST's validation is
exercised through the route tests and `compile.test.ts`.
