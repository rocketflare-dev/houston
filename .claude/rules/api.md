---
paths:
  - worker/**
  - shared/types.ts
---

# API Patterns

`worker/index.ts` builds `app` (`new Hono<AppEnv>().basePath('/api')`), mounts the route files and exports the Worker
(`fetch` sends `/v1/*` to the separate `ingest` app, `/mcp` to `mcp`, `/oauth/*` and `/.well-known/*` to `oauth`, everything else to `app`; `scheduled` runs the monitors, issue alerts and pruning, and the model prices, daily and after each deploy) and the
`Tail` class. Route map and mount order: `worker/CLAUDE.md`.

## Every route ships with its CLI command and its MCP tool
- A new route lands in the same change as its entry in `cli/src/routes.ts`, the command that calls it (`.claude/rules/cli.md`)
  and the tool that does the same (`cli/src/tools.ts`, `.claude/rules/mcp.md`).
- A new parameter or body field: the command's flag and the tool's argument. A removed or renamed one goes from both.
- A new answer field reaches both by itself (`--json` and the tool give the route's JSON). A new error code needs words in
  `shared/api-error.ts` if the server's `message` isn't enough; the CLI and the tools share them.
- Browser-only routes go in `NO_COMMAND` with the reason, and then need no tool; keep that list short. A command that
  shouldn't be a tool (admin writes, ingest) goes in `NO_TOOL`.

The edit hook reports a gap as soon as you save a file under `worker/`; `npm test` fails on it.

## Auth
- `requireUser` (`worker/auth/session.ts`) is mounted once in `index.ts` after `/api/auth`: everything below it needs a
  user. Never add auth inside a route file; read `c.get('user')` (`{ id, email, isAdmin }`) and `c.get('auth')`
  (`{ via: 'session' | 'token', hash, tokenId? }`, or `{ via: 'mcp' }` for an MCP tool's call, made in process as its user: no hash).
  A route for people in a browser only checks `via === 'session'`, which shuts out both others.
- `requireAdmin` answers non-admins `404 not_found`, the same as an unknown route, so admin routes stay hidden. Admin
  routes live under `/api/admin/*` (`worker/admin.ts` mounts projects and channels there).
- `authenticate()`: an `Authorization` header means Bearer CLI token only, never the cookie. That is why such a request
  skips the cross-origin write check (a browser can't add the header cross-site without a preflight we never answer).
- `crossOriginWrite` (`worker/lib/auth-utils.ts`) refuses a cookie write (not GET/HEAD/OPTIONS) whose `Origin` is
  foreign, `403 forbidden`; no `Origin` = not a browser, allowed. Routes that must be same-origin even then (CLI
  confirm, app consent) check `Origin` themselves.
- Ingest (`/v1/*`) is outside all of this: project API key (`projectForKey`), no session, no CSRF check.

## Project scope
Query, monitor, issue and tail routes take `?project=<id or slug>`, resolved by the shared `requireProject`
(`worker/lib/project-scope.ts`) and set as `c.get('projectId')`: missing `400 project_required`, unknown
`404 project_not_found`. `?project=*` (`ALL_PROJECTS`, `shared/project-scope.ts`) is every project, on `GET /api/issues`,
`GET /api/monitors`, `GET /api/db/queries` and `GET /api/llm/usage` only: their handlers use `projectsOf` (the last two through `insightsOf`) and
come before the router's `use('*', requireProject)`, if it has one, which answers `*` with `400 project_required`. Items in those lists carry `project` (name, slug; issues and monitors its id too). `GET /api/overview`
takes no project. Never
take a project id from a body. Projects are shared by every signed-in user; only settings and keys are admin only.
The exception is `/api/cube/*` (`worker/cube.ts`): drizzle-cube's client appends paths to one base URL, so scope travels
in the optional `X-Houston-Project` header (id or slug; unknown `404 project_not_found`) and means that project only;
without it a request covers every project (`project_id IN (…)` over all of them). `X-Houston-Range` (`last=24h` or
`from=<ms>&to=<ms>`) is the window for its queries that state none.

Dashboards and notebooks (`worker/dashboards.ts`) are not project routes: their scope is a stored property, set with
`projectId` in the body (id or slug, null = cross-project; unknown 400 `project_not_found`), and `?project=` /
`?scope=` on their lists are filters only.

## Responses
- Errors are `c.json({ error: '<snake_code>', message? }, status)`; `message` is plain English for the user when it
  helps (`unanswerable`, `rate_limited`, `busy`). Extra fields are fine (`issues` for a bad AST, `retryAfter`). Codes in
  use: `rate_limited` 429 (with `retryAfter` and `Retry-After`), `unauthorized` 401, `forbidden` 403, `not_found` 404, `invalid_*` 400, `*_taken` / `last_admin` 409, Basin
  kinds (`not_configured` 503, `bad_query` 400, `unauthorized`/`unavailable` 502, `timeout` 504), `internal` 500.
- Routers with Basin work set `onError` to map `BasinError` (`ERROR_STATUS`) and `CompileError` (400) and log the rest. `sql_not_stored` 503 is an install without the `DATA` bucket.
- Success bodies are named objects (`{ projects }`, `{ rows, meta }`, `{ monitor }`), `201` on create.
- Bodies: `await c.req.json().catch(() => ({}))`, then validate by hand or with the zod schema from `shared/`.
- Secrets never leave in a response: Slack URLs and Echo keys are write-only, keys and tokens are shown once on create.
- Work after the response (emails, `query_stats`, `ingest_stats`, tail forwarding, issues) goes in `c.executionCtx.waitUntil`
  with its own `.catch` that logs.

## Route tests (`worker/lib/*-routes.test.ts`)
Run the real app with `worker/lib/test-app.ts`: `testEnv()` (migrated node:sqlite D1, fake streams and tail),
`signedIn(t, id, email, admin?)` or `browser(t)` (a cookie jar against `app.request`), `exporter(t)` for `/v1`,
`fakeBasin(answer)` stubbed as global `fetch` (records the SQL). Each test awaits `waitUntil` work. Cover the auth
edges (anonymous 401, non-admin 404, foreign Origin 403, missing/unknown project) for every new router.
