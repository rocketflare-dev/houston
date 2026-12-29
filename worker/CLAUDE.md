# worker/

The Worker: API route files (`*.ts` here), auth (`auth/`), logic and D1 access (`lib/`), the `Tail` object
(`tail-do.ts`). Conventions: `.claude/rules/api.md`, `.claude/rules/database.md`.

## index.ts (in this order)
1. `export { Tail }`; `app = new Hono<AppEnv>().basePath('/api')`.
2. `crossOriginWrite` check on every request without an `Authorization` header (403 `forbidden`).
3. `signInMethods(env)` (warns once per isolate when no sign-in method is on).
4. `/auth` (public: `auth/CLAUDE.md`; `POST /auth/dev-login` is local dev only, 404 elsewhere).
5. `requireUser`, then `/projects` (`projects.ts` `projectRefs`), `/cli-tokens`, `/admin` (`admin.ts`: `requireAdmin`;
   users, plus `projectAdmin` and `channelAdmin`), `/tail` (`tail.ts`), `/overview` (`overview.ts`), `/monitors` and `/channels` (`monitors.ts`), `/issues` and `/issue-alerts` (`issues.ts`),
   `/cube` (`cube.ts`), `/db` (`db.ts`), `/llm` (`llm.ts`), `/dashboards` and `/notebooks` (`dashboards.ts`), `/` → `query.ts` (`/query`, `/query/histogram`, `/query/ask` → `ask.ts`, `/traces/*`,
   `/facets/*`, `/services`, `/events`, `/saved-queries`), and `/connections` and `/oauth/consent` (`connections.ts`).
6. `notFound` → 404 `not_found`. The default export sends `/v1/*` to `ingest.ts`, `/mcp` to `mcp.ts`, `/oauth/*` and `/.well-known/*` to `oauth.ts`,
   the rest to `app`, and sets the CSP and security headers on all (`lib/security-headers.ts`; WebSocket upgrades pass untouched; static assets get the
   same from `public/_headers`, held to it by its test); `scheduled` runs `runMonitors` and
   `runIssues` (alerts, hourly pruning: `lib/issues/CLAUDE.md`), and `runPrices` (the model prices, "Model prices" below) and hourly `pruneMcp`, each in its own `waitUntil`.

Every route and its CLI command: `cli/src/routes.ts`.

## Route files
| File | Routes | Notes |
|---|---|---|
| `admin.ts` | `/api/admin/users[/:id[/admin\|disable\|enable]]` | invite, make/remove admin, disable, enable, delete; 409 `last_admin` |
| `projects.ts` | `GET /api/projects`; `/api/admin/projects[/:ref[/keys[/:keyId]]]` | everyone gets id, name, slug; settings and keys admin only |
| `query.ts` | query, histogram, traces, facets, services, events, saved queries | `requireProject` (`?project=`); `worker/lib/query/CLAUDE.md` |
| `ask.ts` | `POST /api/query/ask` | `worker/lib/ask/CLAUDE.md` |
| `tail.ts`, `tail-do.ts` | `GET /api/tail` (WebSocket) | `worker/lib/tail/CLAUDE.md` |
| `overview.ts` | `GET /api/overview` | below |
| `monitors.ts` | `/api/monitors…`, `GET /api/channels`, `/api/admin/channels…` | `worker/lib/monitors/CLAUDE.md` |
| `issues.ts` | `GET /api/issues`, `GET\|PATCH /api/issues/:id`, `GET\|PUT /api/issue-alerts` | `worker/lib/issues/CLAUDE.md` |
| `cube.ts` | `GET /api/cube/meta`, `GET\|POST /api/cube/load`, `POST /api/cube/batch`, `GET /api/cube/sql`, `POST /api/cube/dry-run`, `POST /api/cube/explain`, `POST /api/cube/agent/chat` | drizzle-cube's REST surface; scope from the optional `X-Houston-Project` header (404 `project_not_found`), else every project; `X-Houston-Range` is the window for queries stating none; 400 `window_too_large`; `/agent/chat` is the notebook agent (SSE; `{ message, history? }`, 400 `invalid_message`; 429 `rate_limited` past `ASK_RATE_PER_MIN`, logged in `ask_calls` as kind `notebook`); `worker/lib/cube/CLAUDE.md` |
| `db.ts` | `GET /api/db/queries`, `GET /api/db/statements/:hash` | `/queries` (also `?project=*`): "Database" below; `/statements` (`requireProject`): `{ hash, text }`, a statement's SQL without its literals, `Cache-Control: private`; 400 `invalid_hash`, 404 `not_found` (never seen in this project, or not written yet), 503 `sql_not_stored` without `DATA`; `lib/sql-texts.ts` |
| `llm.ts` | `GET /api/llm/usage` | also `?project=*`; "Model calls" below |
| `llm.ts` | `GET /api/llm/prices` | `{ prices, sync }`, no project: every price a call can get, and the last sync; "Model prices" below |
| `dashboards.ts` | `GET\|POST /api/dashboards`, `GET\|PATCH\|DELETE /api/dashboards/:id`, `POST /api/dashboards/:id/reset`; the same for `/api/notebooks` (no reset) | shared by every user; list `?scope=project\|cross\|all`, `?project=` (filter, 404 `project_not_found`), `?owner=me\|others\|all` → `{ mine, others }`; scope is `projectId` in the body (400 `project_not_found`); `invalid_name`, `invalid_config`; a dashboard's config states no time of its own (`shared/dashboards/normalize.ts` `ownTimeless`, on create, update and read: no date-range filters or `dateRange`s, no time dashboard filter; the top bar's range is the window); builtin dashboards (`builtin` name, e.g. `overview`, also usable as `:id`) are created on the first list, reset (409 `not_builtin` otherwise) and never deleted (409 `builtin`); D1 in `lib/cube-items.ts`, `lib/dashboards.ts` |
| `ingest.ts` | `POST /v1/logs\|traces\|metrics` | below; pipeline in `shared/otlp/CLAUDE.md` |
| `oauth.ts` | `GET /oauth/authorize`, `POST /oauth/token\|revoke`, `GET /.well-known/oauth-protected-resource[/mcp]\|oauth-authorization-server\|openid-configuration` | the MCP server's sign-in, public, outside `/api`; CORS open on all but authorize; unknown paths 404; `lib/mcp/CLAUDE.md` |
| `mcp.ts` | `POST /mcp` | the MCP server, outside `/api`: an app's access token or a CLI token; its tools call `app` in process; 401 with `WWW-Authenticate`, 403 `forbidden` (Origin) or `mcp_disabled`, 405, 413 `too_large`; `lib/mcp/CLAUDE.md` |
| `connections.ts` | `GET /api/oauth/consent/:id`, `POST /api/oauth/consent` | `{ requestId, approve }` → `{ redirectTo }`; a cookie session only (401), our own `Origin` on the POST (403 `forbidden`), 403 `mcp_disabled`, 404 when expired, answered or unknown |
| `connections.ts` | `GET /api/connections`, `DELETE /api/connections/:id` | your own: `{ connections, server: { enabled, url } }`, ended ones for 30 days; 404 otherwise |
| `connections.ts` | `GET\|PUT /api/admin/mcp` | `{ enabled, url }`, body `{ enabled }` (400 `invalid`): the MCP server's switch, admin only |
| `email.ts` | (none) | `sendEmail` (Resend) and the email templates (inline colours: mail clients can't read tokens) |

## Project scope (`lib/project-scope.ts`)
`requireProject` is the one `?project=<id|slug>` middleware (`projectOf` is the same as a function: the tail uses it);
400 `project_required`, 404 `project_not_found`. `?project=*` is every project, only on `GET /api/issues`,
`GET /api/monitors`, `GET /api/db/queries` and `GET /api/llm/usage` (`projectsOf`; before or without `requireProject`); anywhere else it is 400 `project_required`.

## Overview (`overview.ts`, `lib/overview.ts`, types in `shared/overview.ts`)
`GET /api/overview` → `{ window, series, recording, projects, attention: { monitors, issues, moreIssues } }`: every project over
the last 24 h, no parameters, D1 only (it costs no scan).
- `projects[]` (by name): `issues` `{ open, new, regressed }`, counted with the issue list's own rule (`shownWhere`), so
  they match what `GET /api/issues?project=<slug>` lists; `regressed` is the issue's flag (open again after being
  resolved), whenever it reopened; `monitors` `{ total, firing, error }` (total includes disabled ones, the others are enabled ones); `received`
  `{ accepted, rejected, failed }`, the rows of the current UTC day (`ingest_stats`), not of the last 24 h.
- `attention.monitors`: enabled and `firing` or `error`, longest first; muted ones too, with `mutedUntil` (null once a
  mute is over). `attention.issues`: the open issues above that are new or regressed, latest seen first, at most 10,
  each a list item as in `GET /api/issues`: `count` and `spark` are its occurrences over the day, per step of `series`
  `{ from, stepMs, points }`; `moreIssues` counts the rest.

## Database (`db.ts`, `lib/db-queries.ts`, `lib/query/insights.ts`; types and rules in `shared/db-insights.ts`)
`GET /api/db/queries?last=|from=&to=` (default 24 h, ≤ 7 d, else 400 `invalid_window`) → `{ totals, projects, queries,
candidates, series, meta }`: a project's statements by total time, or every project's in one list (`?project=*`), what to optimise among them, and the load per bucket. Five Basin
queries at once (kind `db`), any failure is the route's.
- Every row has its `project` (`{ slug, name }`): the same SQL in two projects is two statements (`statementKey`). `projects[]` has the
  totals of each one with calls; `busy` is a share of its own project's time.
- `?project=*` (`insightsOf`, `lib/insights-route.ts`: the ids are D1's; no projects, no query and an empty answer; booked with a null
  project, as a cube query): four queries, and candidates are ranked over every statement Basin gave before the list is cut. The 200
  are `pickRows` (`lib/pick-rows.ts`): half are the first ones by each sort and by time at stake, whosever they are, so any
  sort starts with the true first ones; half go round the projects, so a busy one can't push the others out.
  `projects[].totals.truncated` says whose were cut.
- `queries[]`: numbers per statement (`DbStatement`), its callers by path (≤ 10, `moreCallers`) and example traces; ≤ 200, `totals.truncated`
  says when there are more. `totals` and `series` cover every call, listed or not. Never any SQL, `summary` names it; `spanName` is what to
  search its spans by when they have no hash.
- `id` / `idKind`: `hash` is `houston.db.query_hash`; `text` is the hash ingest would have given spans stored without one
  (`hashStatement` over their raw text, so they join the newer spans of the statement), whose SQL may only be in the
  `traces.slowest` span; `name` (`name-` + 16 hex) groups spans with no readable SQL by span name.
- Groups that join (`approximate`): sums add up, percentiles are the highest group's.
- `candidates[]`: `dbCandidates` over `queries`, thresholds and what "time at stake" means per kind are its constants and
  types. Wording says likely: only the client's side is known.

## Model calls (`llm.ts`, `lib/llm-usage.ts`, `lib/query/insights.ts`; types in `shared/llm-usage.ts`)
`GET /api/llm/usage?last=|from=&to=` (window as `/api/db/queries`, `lib/insights-route.ts`) → `{ totals, projects, models,
paths, services, rows, series, prices, meta }`, for the AI page and `houston llm`. Three Basin queries at once (kind `llm`), any failure is the route's.
- `?project=*`: a model is one entry over every project, with `projects[]` (each one's numbers for it, by cost); a path, a
  service and a row are their `project`'s own. Lists are cut by `pickRows`, by every sort; `totals.cutProjects` says whose.
- Every list entry is an `LlmStats`: calls, errors, replies cut at the token limit, calls without usage, traces, total / p50 /
  p95 / max, tokens (each counted once: uncached input, output, cache read, cache write), cost, the slowest call. Each list
  has its own percentiles from Basin; never work one out from another's. `rows` is the finest: provider, model,
  operation, path, service, agent. Lists come by cost, ≤ 200 each; `totals.cut` says when something is missing.
- `model` is the one asked for (so failed calls sit with the rest), the price is that of the one that answered, else of
  the one asked for; `models[].billed` lists them with their prices.
- Cost is worked out in the Worker at today's prices, also for past calls: base tier list prices, no batch, long-context,
  regional or longer cache-lifetime rates. `cost` null: nothing in it has a price. `unpriced`: calls to models
  without a price, and tokens left out of the cost (theirs, and cached ones where no cache price is known), so a cost
  beside `unpriced.tokens` is a floor. `noUsage` calls are in neither.
- `totals.unreadable`: spans named like model calls (`chat …`) whose attributes are over 2,000 bytes, in no other number.

## Model prices (`lib/prices/`)
- `store.ts` `refreshPrices`, from the cron: 24 h after the last success, 1 h after a failure, and on the first run of a newer
  deploy (`CF_VERSION_METADATA.timestamp` against `app_state.genai_prices_deploy`), which asks without the ETag, so a changed
  `parse.ts` reads the whole file again. It claims the run in one
  conditional upsert of `app_state.genai_prices_due_at` (so overlapping crons fetch once), then GETs two sources, each kept and checked on its own (one failing leaves the other's
  result; both are asked again after the hour): `GENAI_PRICES_URL`, and Cloudflare's pricing page as markdown (`WORKERS_AI_URL`), which is
  the only source for Workers AI once read, as the price file is behind on it. Each with its stored ETag (https only, redirects not followed, 30 s, 16 MiB counted as it streams). The request has no install
  detail in it (Cloudflare itself adds its `CF-Worker` header, the zone's name, to a Worker's requests).
- `parseWorkersAi` takes the page's `| @cf/… | $n per M input tokens <br> …` rows; a model with any other unit is left out.
- `parsePrices` trusts nothing in the file: own properties only, first-party providers (`providers.ts`), text, embedding,
  `decisions` and `extraction` models, finite prices up to $2,000 per 1M tokens, ≤ 5,000 entries. Input or output at 0 counts as no price (the file
  uses 0 for "billed per request" and "not known yet"), so such a model shows as unpriced rather than free; so does a cache
  read at 0. The output of the last three (billed for input alone) and a cache write may be 0. Regional `bedrock/…/` and `azure/…/` keys are left out.
- A file that fails any of this, or has under half the entries of the last one from the same URL, changes nothing.
- `priceOf(provider, model)`: the fetched price of that provider (exact id, then `normaliseModel`), else null: there is
  no fallback table, an old price would pass for a current one. Without a provider only a bare id counts, as its
  maker's. Never another provider's price: a call through a gateway houston doesn't know is unpriced.
- `listPrices` (`GET /api/llm/prices`; types in `shared/model-prices.ts`): the fetched prices and `sync` (`sources`: each `name`, `host` and `checkedAt`; `nextAt`), read from D1 each time.
- Parsed prices are kept 5 min per isolate for `loadPrices`. `GENAI_PRICES_URL` empty: no fetching and no prices.

## Projects and keys (`projects.ts`, `lib/projects.ts`, `lib/api-keys.ts`)
Projects are shared by every signed-in user; `GET /api/projects` returns id, name and slug only (the switcher). A
project `:ref` is its id or slug (`getProject`). Keys are `hs_` + 43 base64url chars, shown once on create, stored as
SHA-256 with a 10-char `prefix`. Ingest calls `projectForKey(db, rawKey)` → `{ projectId, keyId } | null`, which
stamps `last_used_at` at most once a minute.

## Ingest (`ingest.ts`, `lib/otlp-body.ts`, `lib/ingest-stats.ts`)
- OTLP/HTTP: `application/x-protobuf` or `application/json`, optional `gzip`; key as `Authorization: Bearer` or
  `x-api-key`. Body cap 8 MiB on the wire and decompressed (`MAX_BODY`).
- Answers in the request's encoding: 200 with `partialSuccess.rejected*` when rows were refused (or only an
  `errorMessage` when the caps dropped attributes, `shared/otlp/CLAUDE.md`), else an empty response. Errors are
  `google.rpc.Status`: 400 bad body (anything decode or flatten throws), 401 key, 413 size, 415 type or encoding, 429
  over `INGEST_LIMIT` (1,000 a minute per key id, `Retry-After: 60`; checked after the key, before the body is read),
  503 send failed.
- `INGEST_MODE`: `fire-and-forget` (default, also for unknown values) answers 200 at once and sends in `waitUntil`
  (failures logged and counted `failed`; a synchronous throw or missing binding counts too). `await` sends first; if
  any send throws: 503 `UNAVAILABLE` with `Retry-After: 5`, rows counted `failed`, and the exporter retries the whole
  request (rows from batches that went through arrive twice).
- After the response: the `ingest_stats` upsert, and `forwardToTail` with the sent rows (logs, spans) when the project
  is being tailed, and `recordIssues` (the errors in sent logs and spans, held ~10 s, then D1: `lib/issues/CLAUDE.md`), and `storeSql`. Dev mode logs one line per request.

- SQL texts (`lib/sql-texts.ts`; what the hash is: `shared/otlp/CLAUDE.md`): `hashSql` takes the SQL out of the spans
  before they are validated; `storeSql` writes it to `DATA` at `sql/<project id>/<hash>` in `waitUntil`, once every send of
  the request went through. Create-only puts, an isolate-wide set of what is stored (added to on success only), at most
  `MAX_PER_REQUEST` (100) new texts a request and 64 KB each. A failed or skipped text is written when its statement next
  arrives; failures are logged and never reach the response. `putTexts` / `getText` take the key prefix, so another kind
  of text can use them.

## Rate limits (`lib/rate-limit.ts`)
`allowed(binding, name, key)`: Workers Rate Limiting bindings (`wrangler.jsonc` `ratelimits`), counted under
`houston:<name>:<key>` so another Worker reusing a namespace id can't share houston's counters. `AUTH_LIMIT` (10 a
minute per `cf-connecting-ip`) on `POST /api/auth/cli/start` and `POST /api/auth/magic-link` (429 `rate_limited`,
`retryAfter`, `Retry-After: 60`) and `GET /oauth/authorize` (a 429 page); `MCP_LIMIT` (120 a minute per IP) on `/oauth/token` and
`/oauth/revoke` (429 `temporarily_unavailable`), and per connection or CLI token on `/mcp` tool calls (a tool error `rate_limited`); `INGEST_LIMIT` on `/v1` (above); `ISSUES_LIMIT` (60 a
minute per project) on issue flushes, dropped past it. A missing binding lets everything through and warns
once per isolate; a binding that throws lets the request through and logs. Counts are per Cloudflare location.

## Gotchas
- A route registered with `.all()` is invisible to the CLI parity check (it reads as middleware).
- `app.request()` in tests skips the default export, so `/v1` tests use `exporter(t)` (it calls `worker.fetch`).
