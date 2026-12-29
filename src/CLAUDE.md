# src/

The SPA. `main.tsx` mounts `App.tsx`, which picks a page from `useRoute()` (`lib/router.ts`), sends signed-out users to
`/login?returnTo=`, non-admins from `ADMIN_ONLY` pages to `/settings/account`, and a moved page's old URL to its new one
(`redirect` route, `shared/settings.ts`). Patterns (look, router, state, a11y):
`.claude/rules/ui.md`. Pure helpers it uses live in `shared/` with tests.

## Pages (`pages/`)
- `Home.tsx` (`/`): is anything wrong, in any project? Always every project over the last 24 h, whatever the switcher
  holds (`useProjectLock`, `useTimeLock`), refreshed every 60 s with the old answers left in place (`useSettled`). Parts in
  `components/home/`, logic in `shared/home.ts` (pure, tested):
  - `StatusBand`: the answer (`homeStatus`: `ok`, `problem` or `unknown`, with its words; the band's colour is that tone)
    and `components/HomeAsk.tsx`, which creates a cross-project notebook named after the question (`nameFromQuestion`) and
    opens `/notebooks/:id?ask=<question>`. The questions it suggests (`homeQuestions`) only fill the field, and hold
    project and monitor names, never telemetry.
  - `ProjectCards`: a slim strip per project, trouble first. `projectState` is the one rule for what counts as a problem
    (the band adds the cards' up) and `projectLink` where the card leads: to the reason for its colour. The whole card
    is that one link (`.stretch-link`, as on the rows below).
  - `Attention`: monitors firing or in error, then new and regressed issues with their hourly counts. `Recent`: deploys,
    grouped by service (`groupDeploys`), dashboards, notebooks.
  - Data: `GET /api/overview` (D1) for the answer, the cards' states and the list; traffic, its hourly bars and deploys are
    one `POST /api/cube/load?last=24h` each (Basin, cached for 5 min by the server). They fail apart: without Basin only
    those parts are missing, with one note saying why.
  An old Explorer link (`/?project=…&f=…`) is redirected to `/explorer` by `App.tsx` (`legacyExplorerRedirect`).
- `Dashboards.tsx` (`/dashboards`) and `components/CubeItemList.tsx` (shared with notebooks): Default (houston's own),
  Mine, Others (with owner); scope filter All / This project / Cross-project (`?scope=`); New (name + scope). With All projects selected, This project
  is off and New starts as cross-project.
- `Dashboard.tsx` (`/dashboards/:id`, or `/dashboards/overview`): title Dashboards / name; the canvas is
  `components/DashboardCanvas.tsx` in a lazy chunk (drizzle-cube, recharts, react-grid-layout and its CSS stay out of
  the main bundle). It composes drizzle-cube's pieces (`DashboardProvider`, `DashboardFilterBar`,
  `DashboardGridSurface`, `DashboardModals`; the canvas holds the config and passes `onConfigChange`, without which
  drizzle-cube's add, edit, duplicate and delete do nothing) and puts Edit / Done, Add chart, Add text, the page's actions (owner,
  scope, Rename, Reset to default or Delete) and the filter bar in the PageBar; viewer filter picks aren't saved. The
  top bar's time range is the cube window (`X-Houston-Range`), so dashboards state no date filter of their own; Refresh
  and Auto (the config's `refresh.intervalSeconds`, default 5 min) refetch every card. `components/CubeRoot.tsx` sets
  up `CubeProvider` on `/api/cube` (`X-Houston-Project` only for a project dashboard, `X-Houston-Range`; keyed by both,
  as the client caches by query alone), registers the `houston` palette from
  `--series-1…8` and toggles `.dark` on `<html>` with the theme. Its `features` (read once per mount): no debug
  button, no date-range filters (`dateRangeFilter: false`), unscaled and editable from a 1024 px canvas
  (`desktopMinWidth`), and `autoGranularity`: the canvas passes `dateRangeHint` (`rangeHint`, the top bar's range
  resolved and snapped as the server does (`snapWindow`: to the minute up to 1 h, 5 min up to 24 h, else the hour), once per range) and drizzle-cube picks each time chart's
  granularity from it (≤ 2 h minute, ≤ 2 d hour, ≤ 60 d day); the saved `granularity` is only the default. Time
  series come back gap-filled to the window from the server (`worker/lib/cube/CLAUDE.md`), so empty buckets are zeros. The rail's Dashboards link opens the last one
  (`lib/dashboards.ts`, localStorage `hs:dashboard`).
- `Notebooks.tsx` (`/notebooks`, after Dashboards in the rail): `CubeItemList` for notebooks. `Notebook.tsx`
  (`/notebooks/:id`): title Notebooks / name; the toolbar has owner, scope (changeable), Rename, Delete; the project
  switcher shows the scope, read-only; the time picker is on: the top bar's range is the window the agent reads
  (`X-Houston-Range`). The canvas is `components/NotebookCanvas.tsx` in the lazy cube chunk: `CubeRoot` +
  drizzle-cube's `AgenticNotebook` (keyed by the notebook, not the theme, so a question in flight survives a theme
  switch), `onSave` PATCHes the config (blocks and messages), "Save as Dashboard" creates a dashboard with the
  notebook's scope and opens it. `?ask=` is read once, passed as `initialPrompt` and removed from the URL (replace).
  `CubeRoot` passes `translations` so drizzle-cube's notebook copy uses houston's words (no "AI" wording).
  Markdown cards (`.dc-markdown-content`) are restyled dense in `index.css`: 13px body, headings in body ink.
  Images from other origins in its markdown are blocked by the CSP (`img-src 'self' data:`, `public/_headers`).
- `Explorer.tsx` (`/explorer`): logs or spans, the top bar's time range (presets + absolute local time), filter chips (fields from the columns
  plus `attr.`/`res.` keys seen in the rows, op by field kind, value with `/api/facets` suggestions), free text, a
  histogram (stacked by severity or status in state colours, drag to zoom, run in parallel with the rows), the dense
  table and a right-hand drawer (fields, attributes, resource; + filter / − exclude; open trace). Aggregate mode: fn,
  field, up to 3 group-bys; a table (click a group to see its events) and a chart by the first group (stacked for
  count/sum, lines otherwise, top-N with `other`). Saved queries (per project) keep the relative range. A relative
  range is resolved once per run (`useResolvedRange`) so rows and histogram agree. Buttons: Tail this query, Create
  monitor.
- `Traces.tsx` (`/traces`): root spans by default (`parent_span_id` absent) with a status histogram; after the list one
  `/api/traces/errors` lookup (over the listed roots' minutes, `rootsWindow`; the page's range with every span listed)
  marks traces holding an ERROR span below an OK root; a row opens `/traces/:id?ts=` (`traceHref`: the time hint is
  always sent, and a root span adds `&dur=`, its duration in ms, so the trace lookup searches only its minutes).
- `Trace.tsx`: the waterfall (`shared/waterfall.ts`: nested by parent, orphans as roots, collapse, error outline,
  self time hatched) with span types (`shared/span-types.ts`: `spanCategory` by semconv and kind, icon and
  `--span-*` tint per type, a muted suffix such as the model and tokens or the route and status). "Colour by" Type
  (default) or Service, remembered in `store/waterfall.ts` (`hs:wf-color`). A legend of the types present (count,
  covered time) highlights one type on click, and the header shows the time per type. The span drawer leads with
  the type, then the SQL (`shared/sql-format.ts`, copy) and chips, the type's semconv attributes, the fields (ids and
  scope behind Details) and the rest. Events (`shared/trace-events.ts`: span events
  and named logs, `.wf-event` ticks at their moment, in the error tone for errors) show on the span's row and in its
  drawer (`components/EventList.tsx`). The trace's logs (`trace_id` eq, ± 1 min) use the Explorer's columns plus a
  Span link that selects the span. `components/SpanType.tsx` has the icon, `SqlBlock` and `Chips`; `components/SpanSql.tsx` shows a span's SQL in a
  drawer (here and `RowDetail`): inline text, else fetched by `houston.db.query_hash` on open (`StoredSql`). SQL is never in a list; the Traces and
  Explorer span tables show the icon in Name.
- `Events.tsx` (`/events`, after Traces in the rail; `shared/events.ts`): the names in the range (`GET /api/events`) with
  a chart by name; `?name=` is one event: a chart and table by `?by=` (its attributes, seen in the rows, then columns;
  default service), its count, unique `user.id` / `session.id` and values of the field, and its latest rows. A value
  or a drawer's filter opens the Explorer with the event's filter kept.
- `Issues.tsx` (`/issues`, after Events in the rail; `shared/issues/view.ts`): errors grouped at ingest, read from D1 (no
  Basin query, no search lag), seen in the top bar's range. `?status=&service=&env=` as the API takes them; without `env`
  the server picks one and the page shows `filters.env`. `components/IssueAlerts.tsx`, at the end of the
  toolbar, says whether alerts are on and sets them (channels, environment, error logs; any user). Says when the project is full, recording is off or the list is
  cut (200). `Issue.tsx` (`/issues/:id`): chart of hourly buckets, latest message and stack (plain text), samples (their
  trace, else the Explorer around then), versions, the service's `deployment.finished` events (its one Basin query; a
  failure stays in that section), Resolve / Ignore / Reopen. `components/IssueParts.tsx`: status, tags, sparkline, and
  "View issue" in `RowDetail` and the span drawer: the id is worked out in the browser (`issueIdentity`, with the project's
  id, not its slug), so the issue may not exist and the page's not-found state says why.
  With All projects selected, the list has a Project column (narrows to that project), links with the row's own slug,
  an "Each project's default" environment (no `env` in the URL; `filters.env` null) and no alert settings (they are per
  project).
- `Services.tsx` (`/services`, after Issues in the rail): `/api/services` per window (the top bar's relative range, as `?window=`, up to 7d); error rates and log errors link to
  filtered Traces / Explorer.
- `Database.tsx` (`/database`, after Notebooks in the rail): one `GET /api/db/queries` over the top bar's range (a longer one
  than 7 days shows its last 7, and says so: `capRange`, `shared/table-view.ts`, which also has the sort and text filter it shares with the AI page). Totals, the load per bucket (`?chart=calls` for calls), "What to look at"
  (`dbCandidates` of `shared/db-insights.ts`: rules, wording and sorting shared with `houston db`) and every statement. State in the URL
  (`shared/db-view.ts`, also the CLI's `--url`): `?kind=slow,busy&sort=-p95&q=&statement=<id>`; `-` is the other way round. Lists name a
  statement by its summary, with the start of its id when others share it (`statementTags`), never by its SQL. `?statement=` opens the
  drawer: the SQL (`StoredSql`; when none is stored, from the slowest span, `shared/statement-sql.ts`), numbers, callers, example traces and
  the Explorer on its hash (else its span name). In `.usage-pane` the wide table scrolls sideways under the candidates.
- `Llm.tsx` (`/llm`, "AI" in the rail, after Database; the page's title too): the model calls the project's services make, one
  `GET /api/llm/usage` over the range, capped as on Database. State in the URL (`shared/llm-view.ts`, also `houston llm --url`):
  `?by=path|service&chart=tokens|time|calls&sort=-p95&q=&open=<group>`. The chart is stacked by model; `modelSeries` picks its
  models once for every measure (the largest share of any one of them), so series, colours and the table's swatches stay put; the rest
  are "other". What has no price reads "unpriced" and isn't drawn, a cost missing some is `≥` with a note (`costText`). Under
  `FEW_CALLS` (20) a percentile is muted and says of how many calls. `?open=` opens the drawer: numbers, the split by everything else
  (`rows`, percentiles of their own), tokens, prices, the slowest call, and the latest calls (`POST /api/query` with `callFilters`,
  tidied by `callsOf`; a path has none, since it is on another span: it links to Traces). Prompts and replies aren't captured.
- Database and AI with All projects selected are the same pages over every project together: one set of totals, one chart, one ranked list; the
  project is a column (`ProjectLink`: narrows to it, keeping the rest of the URL that still makes sense: `narrowDb`, `narrowLlm`), never a
  section. A row is its project and id (`statementKey`, `LlmGroup.key`), in the URL `?statement=` / `?open=` with `&in=<slug>`; `openStatement` and
  `openGroup` give nothing when that is another project's (switched with the drawer open). SQL, traces, Explorer and `/api/query` get the
  row's own slug. On AI a model is one row for all projects, its drawer lists them with each one's slowest call; paths and services
  are per project; `?by=project` exists only here.
- `Tail.tsx` (`/tail`): `worker/lib/tail/CLAUDE.md`; client `lib/tail.ts` (`TailClient`, `useTail`) and `shared/tail.ts`.
  Newest on top; scrolling away or Pause holds new rows (≤ 5000) behind "N new · Jump to live"; the page keeps 1000;
  status line with connection state, reconnect countdown (1 s doubling to 30 s, jittered), rate, dropped. A reconnect's
  replay is de-duplicated against rows on the page. "Open in Explorer" goes back.
- `Monitors.tsx`, `Monitor.tsx`, `MonitorEdit.tsx`, `Channels.tsx`: list (state, condition, last value, checked, mute;
  with All projects selected a Project column, and firing first: `firingFirst`),
  detail (value chart with threshold and recovery as dashed lines, per-group table, events), editor (the Explorer's
  FilterBar and AggControls with one "per" field, condition, live preview and Test now, channel picker; its Notify
  section links admins to `/settings/channels`), channels (`/settings/channels`, admins: add, edit, test, delete; what uses each: monitors, projects' issue alerts). `/monitors/new` takes the Explorer's query string. The form's state and its conversions (query string
  → draft, monitor → draft, draft → spec, thresholds typed in % or ms; `specOf` for PUT) are `shared/monitor-draft.ts`;
  the charts show the groups the evaluator checks (`worker/lib/monitors/CLAUDE.md`).
- Settings (the rail's Settings item; every page in `components/SettingsLayout.tsx`, the settings nav: You, Reference, then Admin
  for admins): `Account.tsx` (`/settings/account`, also the rail's address): your CLI sessions, and the apps
  connected to the MCP server as you (`components/ConnectedApps.tsx`, with the server's URL to copy: `McpUrl.tsx`). `ModelPrices.tsx` (`/settings/prices`):
  every model price in use and the last sync, `GET /api/llm/prices` once, searched and sorted here (`shared/model-prices.ts`, state in the URL). Admin only:
  `AdminUsers.tsx` (`/settings/users`), `Projects.tsx` and `ProjectSettings.tsx` (`/settings/projects[/:slug]`),
  `Channels.tsx` (`/settings/channels`), `McpSettings.tsx` (`/settings/mcp`: the MCP server's switch and URL).
- `CliConfirm.tsx` (`/cli`): the person types the code `houston login` shows (never from the URL: an old
  `?code=` is ignored and dropped); a full code (`normalizeCode`, `shared/cli-code.ts`) is looked up and confirmed at once
  (the done screen names the machine and "started N s ago"); a wrong one is an error under the kept field. 
  `Consent.tsx` (`/consent?request=<id>`): approves an app for the MCP server (`worker/lib/mcp/CLAUDE.md`); what the app says
  of itself is shown as text only, and `location.assign` takes the browser back to it. `Login.tsx` and
  `Verify.tsx` share `AuthFrame` (split form and rail-toned panel). `Placeholder.tsx` is the Not found page.

## Components and lib
- The time range is app-wide (`store/range.ts`, localStorage `hs:range`; rules in `shared/query/range.ts`):
  `useGlobalRange` (in `useExplorerState`) shows the URL's range when it has one and remembers it, else the remembered
  one, written into the URL (replace) so links stay shareable. Services follows a relative range (`?window=` sets it);
  an absolute one shows its default. Links that should keep the user's range (Tail → Explorer) carry none.
- Results columns (Explorer, Traces and Tail; `shared/columns.ts`, `store/columns.ts` in localStorage `hs:columns` per signal,
  `lib/columns.ts`): defaults add Method, Route, Status, Event (logs) and a muted `key=value` Attributes summary (spans: Domain,
  `attr.server.address`, Path, `attr.url.path`, and duration too); empty defaults hide. `ColumnEditor` in the table head adds (columns, `attr.`/`res.` keys seen), reorders,
  removes, resets. `?cols=` wins for the view; remembered non-default columns are written into the URL (replace).
  Saved queries keep them (`columns`). Header edges drag (or ←/→) to resize, double-click to reset; widths stay in
  localStorage `hs:column-widths` per signal, never in the URL. The trace's logs keep fixed columns.
- `HistogramPanel` shades the last `SEARCH_LAG_MS` (`shared/freshness.ts`, 2 min) when the window reaches it: band,
  dashed edge, muted buckets, a note pointing to Tail.
- `components/Shell.tsx`: the rail (nav, `ThemeSwitch`, account) and the header, two rows fixed above the scrolling
  page. Row 1, the same on every page: the title (left), then the project switcher (All projects, then each; `useSession`, localStorage
  `hs:project`), the time picker and Refresh (+ Auto where the page offers it). Row 2: the page's toolbar, absent when
  the page has none. `components/PageChrome.tsx` is how a page fills them (state in `store/chrome.ts`): `<PageTitle>`,
  `<PageBar>` (portals; `below` for full-width strips such as the Explorer's Ask and filter rows), `<PageHeader>`
  (title + right-aligned toolbar), `useTimeControl` (turns the picker on: Explorer, Traces, Events, Issues, Services, Database, AI, dashboards,
  notebooks; off while a dashboard is edited), `useRefreshControl(run, autoSeconds?)`, `useProjectLock` (dashboards and
  notebooks: the switcher shows the item's scope, read-only; Home: all projects), `useTimeLock` (Home: a fixed range, read-only), `useItemProject` (one issue or monitor: its project and the
  scope its list goes back to). Controls a page doesn't turn on stay in place, disabled with the reason.
- The project (`shared/project-scope.ts`, `decideProject`, pure and tested): `App.tsx` lists the pages that look at one
  (`PROJECT_PAGES`) as `list` (Issues, Monitors, Database, AI, Dashboards, Notebooks: one or `*`), `one` (Explorer, Traces, a trace,
  Events, Services, Tail, New monitor) or `item` (an issue, a monitor, its editor), and wraps them in
  `components/ProjectScope.tsx`. It keeps `?project=` and the switcher in step (a link opens its project, switching
  rewrites the URL with replace) and, with All projects selected, shows `PickProject` instead of a `one` page. An item
  opened with All selected keeps it: the switcher shows the item's project, read-only, and its breadcrumb goes back to
  `?project=*`. An item whose URL names no project asks for it too, and puts the answer in the URL only.
  Pages read the result from `lib/project.ts`: `useProjectScope` (a slug or `*`, list pages) or `useProjectParam` (a slug,
  never `*`); null means no project yet.
- `lib/explorer.ts`: `useExplorerState`, `useResolvedRange`, `useSlashFocus`. `lib/api.ts`: `api()`, `withProject()`,
  `errorText`. `lib/useAsync.ts` (`useSettled`: the last answer while the next one loads), `lib/facets.ts`, `lib/monitors.ts`, `lib/theme.ts`.
- `Usage.tsx`: what Database and AI share: `StatStrip` / `Stat`, `Choice` (joined buttons), `SortHead`, `ProjectLink`, `RangeCut`.
- `States.tsx`: `Loading`, `Empty`, `ErrorState` (Basin `not_configured` gets its own wording, once per page), `Notice` (a strip: what
  the page's numbers leave out).
- `AskBar.tsx`: Ask (`worker/lib/ask/CLAUDE.md`). `LogoMark.tsx`: the tracking dish (`size` prop; ink in
  `currentColor`, dish and signal in the `--logo-*` tokens), the same art as `public/logo.svg` and `public/favicon.svg`.

## Gotchas
- The CSP (`public/_headers`, `worker/lib/security-headers.ts`) allows no inline script and nothing from another
  origin: scripts are files (the theme bootstrap is `public/theme-init.js`), images same-origin or `data:`. `npm run
  dev` doesn't apply `_headers` (Vite needs its inline preamble); check the CSP with `npx vite preview` after a build.
- Every query API call needs `withProject()`; a missing project is a 400, not an empty result, and so is `*`
  anywhere but the issue and monitor lists.
- Metrics are charted only on dashboards (the cubes); the query pages are logs and spans.
- No component tests: move logic worth testing into `shared/`.
