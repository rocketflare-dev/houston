# houston

Workers-native observability: OTLP logs, traces and metrics in (`/v1/*`), stored as Iceberg tables on R2 via Basin,
then searched (Explorer, Traces, Events, Services), judged (Database, AI: the queries and model calls of a project, or of all), charted (Dashboards), tailed live, alerted on (Monitors), grouped into issues (errors) and asked about in
plain words (Ask, notebooks), from the app, the `houston` CLI or an AI client (the MCP server, `/mcp`). One team per install: invite-only users, admins, projects shared by everyone. MIT.

**This repo is public: no secrets, no personal or customer details** (code, comments, docs, tests, fixtures,
commit messages): no account or resource ids, email addresses or production domain. `wrangler.jsonc` holds
placeholders; real values go in `.dev.vars` (dev) or `deploy.jsonc` (production), both gitignored. **Don't name other
products the design draws on.**

## Stack
- One Cloudflare Worker (`worker/index.ts`): the Hono API under `/api` (`worker/`), OTLP ingest under `/v1`
  (`worker/ingest.ts`, its own Hono app), the MCP server at `/mcp` (`worker/mcp.ts`) with its OAuth sign-in (`worker/oauth.ts`),
  and the React 19 SPA (`src/`, `index.html`) for every other path (assets `not_found_handling: single-page-application`;
  `run_worker_first` lists the Worker's paths).
- D1 (SQLite) with plain prepared statements, no ORM. Basin streams (`LOGS`, `SPANS`, `METRICS`) write Iceberg tables
  in R2 (`DATA`, which also holds each statement's SQL, `sql/<project>/<hash>`: spans carry only the hash); errors are also grouped into issues in D1 at ingest (`worker/lib/issues/`). Queries go to Basin SQL over HTTP. drizzle-cube (with drizzle-orm as its Basin query builder only) is
  the semantic layer under `/api/cube` (`worker/lib/cube/`: Logs, Spans, Metrics cubes; results cached in the `CACHE`
  KV namespace). The `TAIL` Durable Object (class `Tail`) runs the live tail. `AI` (Workers AI) answers Ask and
  notebooks. Cron `* * * * *` runs the monitors, issue alerts, the pruning and, once a day and after each deploy, the
  model price refresh (`worker/lib/prices/`).
- drizzle-cube's React UI (with recharts) draws the dashboard and notebook pages only, in a lazy chunk; every other
  chart is hand-rolled SVG.
- Tailwind v4 + daisyUI 5 (themes in `src/theme.css`), zustand (`src/store/`), a hand-rolled router. Vite 8 +
  `@cloudflare/vite-plugin` runs Worker and SPA together in dev.
- `cli/`: the `houston` CLI, an npm workspace (commander + chalk, bundled by esbuild). `otel/`:
  `@rocketflare/houston-otel`, the Workers and Node client (logs, request, fetch, SQL and gen_ai spans to houston over OTLP/JSON; no
  runtime dependencies; `otel/CLAUDE.md`), an npm workspace built by `tsc`. `shared/`: pure TypeScript used by the
  Worker, the SPA and the CLI (zod for the query AST and monitor specs).

## Commands
- `npm run dev` (= `vite --port 5299`). Dev mode is `APP_URL` on localhost (`isDevMode`): sign-in links follow the
  request's port and are logged to the console when there is no `RESEND_API_KEY`, and `/login` shows an "Admin login"
  button that signs you straight in as the admin (`POST /api/auth/dev-login`, 404 outside dev).
- `npm test` (vitest: `shared/**`, `worker/lib/**`, `cli/src/**`, `otel/test/**`), `npx tsc -b` (app, worker, node,
  `cli/` and `otel/` tsconfigs), `npm run build` (typecheck, Vite build, CLI bundle, `otel/dist`). Run all three before
  you finish.
- `npm run spec` (`spock check`: the models in `spec/`, on the GPU when it can). Run it when a protocol or state machine
  they cover changes; if the code and a spec disagree, fix the code or correct the spec against the docs, never weaken
  an invariant to pass.
- `npm run otel:dogfood` sends a request with SQL, gen_ai and logs through `otel/` to the running dev server.
- `npm run cli -- <args>` runs the built CLI (`cli/dist/cli.js`); `npm run cli:parity` runs the route/command/tool check.
- `npm run db:migrate:local` / `db:migrate:remote`; `npm run cf-typegen` after changing vars or bindings.
- `npm run deploy:config` (writes `wrangler.production.jsonc`), `npm run deploy` (config + build + `wrangler deploy`).
- CLI release: `npm version patch|minor` in `cli/`, commit, push a tag `cli-v<version>`;
  `.github/workflows/publish-cli.yml` publishes to npm. Never run `npm publish` locally (`cli/CLAUDE.md`).
- Workers client release: `npm version patch|minor --workspace otel` (and `SDK_VERSION`), commit, push an annotated
  tag `otel-v<version>`; `.github/workflows/publish-otel.yml` publishes (`otel/CLAUDE.md`).
- Scripts run with `node --experimental-strip-types scripts/<name>.ts`: `seed.ts`, `basin-setup.ts`, `explain.ts`,
  `match-parity.ts`, `ask-bench.ts`, `notebook-bench.ts`, `gen-otlp.ts`, `deploy-config.ts`, `cli-parity.ts`,
  `otel-dogfood.ts` (`scripts/CLAUDE.md`).
- Dev doesn't run crons: trigger the monitors with
  `curl -X POST 'http://localhost:5299/cdn-cgi/local/explorer/api/local/scheduled?worker=houston' -H 'content-type: application/json' -d '{"cron":"* * * * *"}'`.

## Layout
```
worker/          Hono routes (index.ts mounts them), ingest, the Tail object; worker/CLAUDE.md has the route map
  auth/          sessions, magic links, Google, CLI device login, dev login (CLAUDE.md)
  lib/           pure-ish logic and D1 access, with tests; query/ cube/ tail/ monitors/ issues/ ask/ mcp/ each have a CLAUDE.md
shared/          pure TS for Worker, SPA and CLI: otlp/ (ingest pipeline), query/ (AST, URL state, matcher),
                 issues/ (error grouping, issue types), helpers
src/             the SPA: pages/, components/, lib/, store/, theme.css (CLAUDE.md)
cli/             the houston CLI (CLAUDE.md); skills/houston/SKILL.md is the agent skill it installs
otel/            @rocketflare/houston-otel, the Workers and Node client: src/ (entries . hono pino sql genai fetch), test/
basin/           stream schemas and pipeline SQL, one set per signal and version (CLAUDE.md)
actions/         the GitHub Action that records a deploy (deploy/, runs `houston deploy`)
spec/            spock models of the monitors' state machine and cron (worker/lib/monitors/CLAUDE.md)
scripts/         dev, setup and check scripts (CLAUDE.md); scripts/spike/ is the original Basin spike
migrations/      D1 schema, numbered
docs/            self-host.md, sending-data.md, cli.md, mcp.md, basin-spike.md (Basin measurements), ask-bench.md,
                 notebook-bench.md
```

## URL layout
- SPA (`src/lib/router.ts`): `/` Home, `/explorer` (an old `/?<explorer state>` link is redirected there), `/traces`,
  `/traces/:traceId`, `/events` (`?name=` one event),
  `/issues` (`?status=&service=&env=`), `/issues/:id` (32 hex characters), `/services`, `/database` (`?statement=<id>` opens one), `/llm` ("AI" in the rail; `?by=&open=<group>`; on both `&in=<slug>` says whose with `?project=*`), `/tail`, `/dashboards`, `/dashboards/:id` (or a builtin's name:
  `/dashboards/overview`), `/notebooks`, `/notebooks/:id` (`?ask=<question>` is sent once: Home's ask box), `/monitors`,
  `/monitors/new`, `/monitors/:id`, `/monitors/:id/edit`, `/cli` (confirms `houston login`: the user types the code),
  `/login`, `/auth/verify`. `?project=<slug>` selects that project; `?project=*` is every project on `/issues`, `/monitors`,
  `/database`, `/llm`, `/dashboards` and `/notebooks`, and the other project pages ask for one (`shared/project-scope.ts`). Settings (`/settings` opens `/settings/account`), with their own nav
  (`components/SettingsLayout.tsx`): `/settings/account` (your CLI sessions), `/settings/prices` (model prices, last sync); admin only (others are sent to
  `/settings/account`): `/settings/users`, `/settings/projects`, `/settings/projects/:slug` (settings and keys),
  `/settings/channels` (notification channels). The old `/account`, `/admin`, `/admin/users`, `/projects`,
  `/projects/:slug` and `/monitors/channels` redirect there (`shared/settings.ts`). Query pages keep their state in the
  query string (`shared/query/CLAUDE.md`).
- `/api/*`: public `/api/auth/*`; everything else needs a session cookie or a CLI token (Bearer); `/api/admin/*` 404s
  for non-admins; query, monitor, issue and tail routes take `?project=<id|slug>`, and the issue and monitor
  lists, `/api/db/queries` and `/api/llm/usage` also `?project=*` (every project); `/api/overview` is every project's health; `/api/cube/*` takes an optional
  `X-Houston-Project` header instead (none = every project); `POST /api/cube/agent/chat` is the notebook agent (SSE).
  Route map: `worker/CLAUDE.md`.
- `/v1/logs|traces|metrics`: OTLP/HTTP with a project API key.
- `/mcp`: the MCP server (`POST` only), with an app's access token or a CLI token as Bearer. `/oauth/*`, `/.well-known/*`: its public sign-in (`worker/lib/mcp/CLAUDE.md`), approved at `/consent?request=<id>` in
  the app. `/settings/mcp` (admin) switches the server on and off; `/settings/account` lists your connected apps.

## Data model (`migrations/`, details in `.claude/rules/database.md`)
Times are epoch ms. Users and sign-in: `users`, `sessions`, `magic_links`, `app_state`, `cli_logins`, `cli_tokens`.
Projects: `projects`, `api_keys` (ingest keys), `ingest_stats`. Query: `query_stats`, `facet_cache`, `saved_queries`.
Tail: `tail_state`. Dashboards and notebooks: `dashboards`, `notebooks`. Monitors: `channels`, `monitors`,
`monitor_channels`, `monitor_state`, `monitor_groups`, `alert_events`. Issues: `issues`, `issue_versions`,
`issue_buckets`, `issue_samples`, `issue_alerts`, `issue_channels`. Ask and notebook questions: `ask_calls` (`kind`).
MCP sign-in: `oauth_clients`, `oauth_requests`, `mcp_grants`, `mcp_tokens`.
Telemetry itself lives in Basin, one shared table per signal (`logs_v1`, `spans_v1`, `metrics_v1`), every row carrying
`project_id`.

## Rules that hold everywhere
- **Every API route ships with its CLI command and its MCP tool in the same change, and a new tool with its command.**
  `cli/src/routes.ts` maps each route to a command (or `NO_COMMAND` with a reason), `cli/src/tools.ts` each command to a tool with
  the same arguments (or `NO_TOOL` with a reason); `npm test` and the `.claude/settings.json` edit hook
  (`scripts/cli-parity.ts --hook`, after edits under `worker/` or `cli/src/`) fail on a gap. `.claude/rules/cli.md`, `mcp.md`.
- **Two writers of Basin SQL, both bounded**: `worker/lib/query/compile.ts` (the query AST) and drizzle-cube through
  `worker/lib/cube/` (cube queries, every WHERE from `scope.ts`, checked by its bounds test). Every query is bounded by
  `project_id`, the `ts` window and the `__ingest_ts` margin. The model in Ask never writes SQL. `.claude/rules/query.md`.
- **Basin streams are immutable**: a schema change is a new `_v2` file set, stream, sink and binding (`basin/CLAUDE.md`).
- **Strict CSP** on every response (`public/_headers` for the SPA, `worker/lib/security-headers.ts` for `/api` and
  `/v1`, kept equal by a test): no inline scripts, nothing loaded from another origin.
- **Colour literals live only in `src/theme.css`** (the `public/` logo files and the email HTML in `worker/email.ts`
  aside), held to WCAG AA by `shared/theme-contrast.test.ts`. Colour carries meaning only. `.claude/rules/ui.md`.
- **The Shell owns the header**: two rows on every page (title, project, time, Refresh; then the page's toolbar),
  filled through `components/PageChrome.tsx`. `.claude/rules/ui.md`.
- **Schema changes are new numbered files in `migrations/`**; never edit an applied one.
- **Pure logic goes in `shared/` or `worker/lib/` with vitest tests.** Route tests run the real app on the node:sqlite
  D1 stand-in with the real migrations (`worker/lib/test-app.ts`). Tests check structure and behaviour, never copy.
- **Clean room**: no names of other products, people or customers anywhere in the repo.
- Style: no semicolons, single quotes, 2-space indent, terse comments; relative imports in `shared/`, `scripts/` and
  `cli/src/` end in `.ts`. `.claude/rules/code-quality.md`.

## Docs in sync
A behaviour change updates its doc in the same change:

| You changed | Update |
|---|---|
| a route, its body or codes | `worker/CLAUDE.md` (or the subsystem's), `cli/src/routes.ts` + the command, `cli/src/tools.ts` + the tool, `docs/cli.md` |
| a CLI command, flag, output or exit code | its MCP tool, `docs/cli.md`, `skills/houston/SKILL.md`, `cli/CLAUDE.md` |
| what MCP tools exist or may do, the sign-in, a limit | `worker/lib/mcp/CLAUDE.md`, `docs/mcp.md`, the consent page (`src/pages/Consent.tsx`) |
| a var, secret or binding | `wrangler.jsonc` comments, `.dev.vars.example`, `deploy.example.jsonc`, `docs/self-host.md`, `npm run cf-typegen` |
| a stream schema or ingest behaviour | `basin/`, `shared/otlp/CLAUDE.md`, `docs/sending-data.md` |
| a table | a new migration, `.claude/rules/database.md` |
| a convention | the matching `.claude/rules/*.md` or folder `CLAUDE.md` |

## Where the detail lives
Rules (loaded by path, `.claude/rules/`): `api.md` (routes, auth, errors), `cli.md`, `mcp.md` (adding a tool), `cloudflare.md` (bindings, config,
dev streams, deploy), `database.md` (D1, tables), `query.md` (Basin SQL, cost), `testing.md`, `ui.md` (look, router,
state), `code-quality.md`.

Folder guides (`CLAUDE.md` in each): `worker/`, `worker/auth/`, `worker/lib/query/`, `worker/lib/cube/`,
`worker/lib/tail/`, `worker/lib/monitors/`, `worker/lib/issues/`, `worker/lib/ask/`, `worker/lib/mcp/`, `shared/otlp/`, `shared/query/`, `src/`, `cli/`, `basin/`,
`scripts/`.

Human docs: `README.md`, `CONTRIBUTING.md`, `docs/self-host.md` (production and real dev data), `docs/sending-data.md`,
`docs/cli.md`, `docs/mcp.md` (connecting AI clients), `docs/basin-spike.md` (why the query rules are what they are), `docs/ask-bench.md`,
`docs/notebook-bench.md`.
