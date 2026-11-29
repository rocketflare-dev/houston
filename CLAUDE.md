# houston

Workers-native observability: OTLP logs, traces and metrics in, stored as Iceberg on R2 via Basin, searched,
tailed and alerted on. MIT, public repo.

**This repo is public: no secrets, no personal or customer details** (code, comments, docs, tests, fixtures,
commit messages). `wrangler.jsonc` holds placeholders; real ids and addresses go in vars or `.dev.vars`. Don't name
other products the design draws on.

## Stack
One Cloudflare Worker serves everything: Hono API under `/api` (`worker/`), OTLP ingest under `/v1`
(`worker/ingest.ts`) and a React 19 SPA (`src/`, `index.html`) for every other path (assets `not_found_handling: single-page-application`, `run_worker_first: ["/api/*", "/v1/*"]`).
D1 (SQLite) via plain prepared statements, no ORM. Tailwind v4 + daisyUI 5 (themes in `src/theme.css`). State is
zustand (`src/store/`). Vite 8 + `@cloudflare/vite-plugin` runs Worker and SPA together in dev.
Bindings: `DB` (D1), `DATA` (R2), `AI`, `ASSETS`, Basin streams `LOGS`, `SPANS`, `METRICS`, the `TAIL` Durable Object
(class `Tail` exported from `worker/index.ts`, SQLite-backed, migration tag `v1`); cron `* * * * *` (`scheduled` runs
the monitors, see Monitors).

## Commands
- `npm run dev` (= `npx vite --port 5299`). Sign-in links follow the request's port and are logged to the console.
- `npm test` (vitest: `shared/**`, `worker/lib/**`, `cli/src/**`), `npx tsc -b` (app, worker, node and `cli/` tsconfigs),
  `npm run build` (also bundles the CLI). `npm run cli -- <args>` runs the built CLI; `npm run cli:parity` the parity check.
- `npm run db:migrate:local` / `db:migrate:remote`; `npm run cf-typegen` after changing vars or bindings (reads
  `.dev.vars.example`, not `.dev.vars`, so local-only settings stay out of `Env`).
- `node --experimental-strip-types scripts/gen-otlp.ts` regenerates `shared/otlp/gen/` (committed) from a pinned
  opentelemetry-proto tag; `scripts/basin-setup.ts` creates the Basin resources (`docs/self-host.md`).
- `npm run deploy` (build + `wrangler deploy`). Production values live in gitignored `deploy.jsonc` (template
  `deploy.example.jsonc`), laid over `wrangler.jsonc` into gitignored `wrangler.production.jsonc` by `npm run deploy:config`
  (`scripts/deploy-config.ts`); deploy and `db:migrate:remote` use it. Other production wrangler commands:
  `--config wrangler.production.jsonc`. `basin-setup.ts --prefix houston_` gives a second install in one account its own
  stream/sink/pipeline names (tables keep theirs).
- Dev data (`docs/self-host.md`): `DEV_STREAM_LOGS|SPANS|METRICS=<id>` in `.dev.vars` make `vite.config.ts` bind those
  real `houston-dev` streams (`remote: true`, dev only; `wrangler.jsonc` keeps placeholders). With `npm run dev` up:
  `scripts/seed.ts --setup` (local project "demo", key in `.seed-key.local`), `scripts/seed.ts` (50k logs, 5k traces,
  metrics over the last 60 min; keep ranges ≤ 60 min), `--follow` (a trickle). `scripts/explain.ts` EXPLAINs the
  compiled queries against the dev tables (files planned vs project only); `scripts/match-parity.ts` runs the matcher
  fixtures through Basin SQL. Run scripts with `node --experimental-strip-types`.
- `scripts/ask-bench.ts --models @cf/a,@cf/b [--only 3,7] [--runs 2] [--verbose]`: 28 questions over the demo data
  scored against expected query shapes (one off-topic, which should be refused), through the dev server (dev lets the
  body pick `model`) as a user it creates in local D1 and deletes when done; results in `docs/ask-bench.md`.
- Dev noise, not a bug: with remote `DEV_STREAM_*` bindings, dev prints bursts of `Error: internal error; reference = …`
  (groups of 3) starting ~2.5 min after the first ingest, even with no traffic. They come from the dev remote-binding
  proxy (each stream call opens an RPC WebSocket session that is never disposed; when it's reaped, outside any
  request, the runtime logs it), so they're in no Worker log or span. Rows still land (checked against Basin SQL) and
  `send()` resolves. Without `DEV_STREAM_*` there are none. A real failed send logs
  `ingest <signal> <project>: send of N rows to <BINDING> failed` and counts as `failed` in `ingest_stats`.

## URL layout
- SPA, hand-rolled router (`src/lib/router.ts`, `navigate()`, `onLinkClick` for `<a>`, `useSearch()` for the query
  string): `/` Explorer, `/traces`, `/traces/:traceId` (waterfall), `/services`, `/tail`, `/monitors`, `/projects`,
  `/projects/:slug` (settings and keys; admin only, like `/admin/users`, others are sent to `/`), `/admin/users`, `/login`,
  `/auth/verify`, `/account` (your CLI sessions; the rail's address links it), `/cli?code=` (confirms `houston login`), `/monitors`, `/monitors/new` (takes the Explorer's query string), `/monitors/:id`, `/monitors/:id/edit`,
  `/monitors/channels`. Tail's query string: `project`, `signal`, `f`, `q` only.
- Query pages keep their state in the query string (`shared/query/url.ts`): `project`, `signal` (default per page),
  `last` or `from`+`to` (epoch ms), repeated `f=field~op~<JSON value>`, `q` (free text), `agg=fn[:field]`, `by=a,b`,
  `all=1` (Traces: every span). Trace pages: `?project=&ts=<hint ms>&span=<selected id>`; Services: `?window=`.
- `/api/*` Hono. Public: `/api/auth/*`. Everything else needs a session or a CLI token (Bearer); `/api/admin/*` 404s for non-admins.
  Writes with a foreign `Origin` are refused (`crossOriginWrite`), unless the request has an `Authorization` header (then
  it is authenticated by that alone, never the cookie).

## Data model (`migrations/`)
Times are epoch ms. `users` (id, email unique lowercased, is_admin, disabled_at, created_at, last_seen_at),
`magic_links` (token_hash, email, return_to, expires_at, used_at), `sessions` (id = SHA-256 of the cookie token),
`projects` (id, name, slug unique), `api_keys` (project_id, name, prefix, key_hash SHA-256, last_used_at, revoked_at).
Projects are shared by every signed-in user (one team). `cli_logins` (device_hash = SHA-256 of the device code, user_code
unique, name, expires_at, user_id + confirmed_at, used_at) and `cli_tokens` (user_id, name, prefix, token_hash SHA-256,
last_used_at, expires_at, revoked_at) in `0009_cli.sql`, see CLI. `query_stats`, `facet_cache`, `saved_queries` (`0005_query.sql`, see Query). `ingest_stats` (project_id, day = UTC midnight ms, signal;
requests, accepted, rejected, failed, bytes, sent_bytes): one upsert per ingest request. Monitors (`0007_monitors.sql`):
`channels` (name, kind email|slack, config_json; shared by all projects), `monitors` (project, name, query_json
{signal, filters, search}, agg_fn/agg_field, group_by, op, threshold, recovery, window_ms, interval_ms, renotify_ms,
enabled, muted_until), `monitor_channels`, `monitor_state` (one per monitor: summary state, since, last_value, last
eval and window, next_eval_at, errors in a row, last_error), `monitor_groups` (per group, `''` when ungrouped: state,
since, value, open, notified_at, seen_at), `alert_events` (state changes per group, group null = the monitor's own
error; value, threshold, window, notice sent; kept 90 days). `ask_calls` (`0008_ask.sql`: user, project, at, model, ms, outcome
pending|ok|repaired|failed|refused|error, error or the refusal reason; the rate limit; kept 30 days).

## Auth (`worker/auth/`, `worker/lib/magic-links.ts`, `worker/lib/users.ts`)
Magic links (via Resend) and optionally Google (below). Links are single use, 15 min, confirmed by a POST from the verify page (a button) so link scanners
can't use them. Invite only: `POST /api/auth/magic-link` gives every valid address the same `{ ok: true }`; a link is
only issued to an existing, enabled user, sent after the response (`waitUntil`) so timing doesn't tell, and a repeat
within 60 s is silently dropped (no 429, which would tell too). Dev (`APP_URL` localhost) without `RESEND_API_KEY` logs the
link; production without it answers 503 `email_disabled`. `ADMIN_EMAIL` bootstraps the first admin, once: the first time it
requests a link it is upserted with `is_admin = 1` and `app_state.admin_bootstrapped_at` is set (same transaction); after that
the address is ordinary (demoted, disabled or deleted, it gets nothing back). Session cookie `hs_session` (30 days, sliding),
`requireUser` / `requireAdmin`, `safeReturnTo`, `appOrigin` (request origin in dev, `APP_URL` in prod).
Google sign-in (`worker/auth/google.ts`, `worker/lib/google.ts`), next to magic links: on only with `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET` (secret) and `GOOGLE_ALLOWED_DOMAINS` (comma-separated) all set; otherwise `GET /api/auth/config`
says `{ google: false }`, the button is hidden and `/api/auth/google/*` 404s. `/start` sets `hs_google` (HttpOnly, Lax,
path `/api/auth/google`, 10 min; state, nonce, PKCE verifier and return_to, HMAC-signed with a key from the client secret)
and redirects to Google (scope `openid email`, S256, `hd` as a hint). `/callback` checks the state, exchanges the code with
the secret and verifier, verifies the ID token (RS256 against Google's JWKS, cached per isolate; `iss`, `aud`, `exp`,
`nonce`), then requires `email_verified` and both `hd` and the address's domain on the list. The user comes from
`enabledUserId` (magic links use it too: the `ADMIN_EMAIL` bootstrap, then an enabled user), and the session is
`createSession`'s. Failures redirect to `/login?error=` `google_failed`, `google_cancelled` or `google_refused` (one
answer for wrong domain, unverified, unknown and disabled).
`MAGIC_LINKS_ENABLED` (`magicLinksOn`: on unless `"false"`; production turns it off in `deploy.jsonc`): off, both
`/api/auth/magic-link` routes 404, `/login` shows only Google, `/auth/verify` says links are disabled, and an invite
emails `<APP_URL>/login` with no token (`deliverInvite`). `GET /api/auth/config` is `{ google, magicLinks }`, plus
`warning: 'no_sign_in_method'` when both are off (`signInMethods` also warns once per isolate; `/login` says so; invites
409 `no_sign_in_method` before creating anyone).
Admin (`worker/admin.ts`): list, invite (creates the user, sends a link), make/remove admin, disable (sets `disabled_at`,
deletes sessions, links and pending CLI logins, revokes CLI tokens), enable, delete (removes their CLI tokens too). The last enabled admin can't be demoted, disabled or deleted (409 `last_admin`).

## CLI (`cli/`, `worker/auth/cli.ts`, `worker/lib/cli-tokens.ts`, `shared/query/cli-filters.ts`, `docs/cli.md`)
**Every API route ships with its CLI command in the same change; the parity test enforces it.** `cli/src/routes.ts` maps
`METHOD /path` (as Hono registers it) to a command; browser-only routes go in `NO_COMMAND` with the reason.
`cli/src/parity.test.ts` walks `app.routes` + `ingest.routes` (method `ALL` = middleware, skipped) and the commander tree;
`scripts/cli-parity.ts` is the same check bundled with esbuild (~0.3 s), run by the `.claude/settings.json` PostToolUse hook
after edits under `worker/` or `cli/src/` (exit 2 + the gaps on stderr; silent when clean).
- Login is device-code style (works over SSH): `POST /api/auth/cli/start` `{ name }` → device code (secret, polled with,
  stored hashed), user code `XXXX-XXXX` (20 consonants), `verifyUrl` `/cli?code=`, 10 min. The page (`CliConfirm`) shows
  the code; its Sign in POSTs `/api/auth/cli/confirm` (cookie session only, Origin required and ours); the next
  `POST /api/auth/cli/poll` mints the token, once (`used` after; `expired`, `invalid`). 500 pending max (503 `busy`).
- Tokens `hsc_` + 43 base64url, prefix 12, 90 days sliding (each use, at most once a minute, moves `expires_at`).
  `authenticate()` (`auth/session.ts`): an `Authorization` header means Bearer only (no cookie fallback); `c.get('auth')`
  is `{ via: 'session' | 'token', hash, tokenId? }`. `POST /api/auth/logout` with a token revokes it. `GET|DELETE
  /api/cli-tokens[/:id]`: your own. The tail passes `x-tail-session: tok:<token_hash>` and the object rechecks those in
  `cli_tokens`; a token upgrade skips the Origin check.
- The package `@rocketflare/houston` (bin `houston`, npm workspace) is commander + chalk, bundled by `cli/build.mjs`
  with the `shared/` code it imports (filters, AST, url state, waterfall, format) into one `dist/cli.js`. Config
  `~/.config/houston/config.json` (600): profiles `{ url, token, project }`; `HOUSTON_URL|TOKEN|PROJECT|PROFILE` override.
  The default server is the placeholder `https://houston.example.com`. Exit codes 0/1, 2 auth, 3 not found, 4 invalid,
  5 unavailable. Never print a token in full (`redact`).
- Agent skill: `skills/houston/SKILL.md` (`houston skill install` writes it to `~/.claude/skills/houston/`).

## Projects and keys (`worker/projects.ts`, `worker/lib/api-keys.ts`)
Settings are admin only: `/api/admin/projects[/:ref[/keys[/:keyId]]]` (list, create, rename, keys) 404s for
everyone else. Every signed-in user gets `GET /api/projects` (id, name, slug only) for the project switcher. Keys are `hs_` + 43 base64url chars,
shown once on create, stored as SHA-256 with a 10-char `prefix`. Ingest authenticates with `projectForKey(db, rawKey)`
→ `{ projectId, keyId } | null` (stamps `last_used_at` at most once a minute).

## Ingest (`worker/ingest.ts`, `shared/otlp/`, `basin/`)
- `POST /v1/logs|traces|metrics`, OTLP/HTTP: `application/x-protobuf` or `application/json`, optional `gzip`; key as
  `Authorization: Bearer` or `x-api-key` (`projectForKey`). Body cap 8 MiB on the wire and decompressed
  (`worker/lib/otlp-body.ts`). Answers in the request's encoding: 200 with `partialSuccess.rejected*` when rows were
  refused, else an empty response; errors are `google.rpc.Status` (400 bad body, 401 key, 413 size, 415 type/encoding,
  503 send failed, `await` mode only).
- `INGEST_MODE` var: `fire-and-forget` (default, also for unknown values) answers 200 at once and sends in `waitUntil`
  (failures logged, counted `failed`; `deliver` never rejects, a synchronous throw or missing binding counts too); `await` sends first and answers 503 as below.
- Pipeline: `decode.ts` (generated `@bufbuild/protobuf` types in `gen/`; JSON hex ids rewritten to base64 first) →
  `flatten.ts` (one row per log record, span, metric point) → `validate.ts` against `basin/<stream>.schema.json`
  (`schema.ts`) → `batch.ts` (≤ 5 MB JSON per `send()`, rows > 1 MB refused) → `send()` (per `INGEST_MODE`).
  In `await` mode, if any send throws: 503 `UNAVAILABLE` with `Retry-After`, rows counted as `failed`, and the exporter retries the whole
  request (rows from batches that went through arrive twice). The `ingest_stats` upsert runs in `waitUntil`.
- Rows: all have `project_id`, `ts` (RFC3339 `Z`, ms), `service` (`unknown_service` if none), `env`, `host`,
  `service_version`, `scope`, `resource`, `attributes` (flat objects keyed by attribute name, minus promoted keys).
  `logs_v1`: `severity` (TRACE…FATAL or UNSPECIFIED), `severity_number`, `severity_text`, `body` (string, 32k cap),
  `event_name`, `trace_id`, `span_id`, `http_*`. `spans_v1`: `trace_id`, `span_id`, `parent_span_id`, `name`, `kind`,
  `duration_ns`, `status`, `status_message`, `http_*`, `events`, `links` (arrays). `metrics_v1`: `name`, `type`
  (gauge, sum, histogram, exp_histogram, summary), `unit`, `description`, `start_ts`, `temporality`, `monotonic`,
  `value` (gauge/sum), `count`/`sum`/`min`/`max`, `buckets` (histogram `{bounds, counts}`, exp
  `{scale, zero_count, zero_threshold, positive, negative}`, summary `{quantiles: [{q, v}]}`); no exemplars.
- Semconv (`shared/otlp/semconv.ts`): old and new names, new wins: `http.request.method`/`http.method`, `http.response.status_code`/
  `http.status_code`, `deployment.environment.name`/`deployment.environment`, `http.route`, `service.*`, `host.name`.
  A key is removed from `attributes`/`resource` only when its value made it into the column.
- Ids are lowercase hex; all-zero or wrong-length ids are dropped (a span without ids or start time is rejected).
- Streams are immutable: a schema change is a new `_v2` file set, stream, sink and binding. Local dev bindings are
  stand-ins that drop rows unless `DEV_STREAM_*` are set (Commands); dev mode logs a line per request.

## Query (`shared/query/ast.ts`, `worker/lib/query/compile.ts`, `worker/lib/basin.ts`, `worker/query.ts`)
- AST (zod `querySchema`): `{ signal: logs|spans|metrics, timeRange: {from, to} (epoch ms) | {last: '15m'}, filters:
  [{field, op, value}], search?, groupBy? (≤ 3), agg? {fn, field?}, orderBy?, limit (≤ 1000, default 100) }`, ≤ 30 days.
  Fields: stream columns (`COLUMNS`, minus json and `project_id`) or `attr.<key>` / `res.<key>` (`KEY_RE`). Keys ingest
  promotes (`shared/otlp/semconv.ts`, the one list flatten also uses; old and new names) are rewritten to their column
  when parsed (`attr.http.route` → `http_route`, `res.service.name` → `service`; filters, groupBy, agg, orderBy, facets),
  only where the signal has the column (metrics keep `attr.http.*`); attribute `deployment.environment*` isn't aliased
  (it only fills `env` when the resource has none). Ops: eq, neq,
  in, not_in, contains (case-insensitive), starts_with, gt/gte/lt/lte, exists (value false = absent); neq/not_in match
  absent fields. A json field's value type picks `json_get_str|float|bool`; grouping and facets use `json_as_text`.
  Aggs: count, count_distinct (`approx_distinct`), avg/min/max/sum, p50/p90/p95/p99 (`approx_percentile_cont`),
  error_ratio (logs severity_number ≥ 17, spans status ERROR). `search` = substring of body (logs) or name.
- `compile.ts` is the only SQL writer: `compileQuery` (rows or aggregate), `compileHistogram` (`date_bin`, bucket from
  `BUCKETS` for ≤ ~60 per window, series = `groupBy[0]`; a series field outside `LOW_CARDINALITY` (severity, status,
  kind, type, http_method, temporality) gets a top-`TOP_SERIES` (8, by rows) CTE joined back, rows outside it summed as
  `other: true`, so the LIMIT never drops buckets; costs a second scan; the response says `topN`), `compileFacet` (top 20), `compileTrace` (± 1 h around a hint),
  `compileServices` (spans RED + log counts). Every query: `project_id`, ts window, `__ingest_ts` margin
  (`INGEST_MARGIN`), LIMIT cap; identifiers double-quoted, strings `'…'` with `''`, `TIMESTAMP '…Z'`.
- `basinQuery(basinConfig(env), sql, {json})`: 20 s timeout; errors are `BasinError` kinds (`not_configured` 503,
  `bad_query` 400, `unauthorized`/`unavailable` 502, `timeout` 504); json columns parsed, µs timestamps trimmed to ms.
  Each query is a `query_stats` row (kind, ms, bytes/files scanned, rows, error) written in `waitUntil`.
- API (session; `?project=<id|slug>` on every route, 400/404 if missing/unknown): `POST /api/query`,
  `POST /api/query/histogram`, `GET /api/traces/:traceId?ts=`,
  `POST /api/traces/errors` (`{ traceIds ≤ 200, from, to }` → the ones with an ERROR span, window + 5 min), `GET /api/facets/:field?signal=&window=` (D1
  `facet_cache`, 5 min per project + signal + field + window), `GET /api/services?window=` (≤ 7d), saved queries
  `GET|POST /api/saved-queries`, `PATCH|DELETE /api/saved-queries/:id` (`saved_queries`, per project, shared).
- Route tests stub `fetch` with `fakeBasin` and sign in with `signedIn` (`worker/lib/test-app.ts`).
- Latency from the Worker: ~1.7–2 s p50, ~2.5–3 s p95 (`docs/basin-spike.md` addendum).

## UI (`src/pages/`, `src/components/`, pure helpers in `shared/`)
- Shell: the rail's project switcher (`useSession`, localStorage `hs:project`); `useProjectParam` keeps `?project=` and
  the switcher in step (a link opens its project; switching rewrites the URL). Every query route gets `withProject()`.
- Explorer (`/`): logs or spans, time range (presets + absolute local time), filter chips (field from the columns plus
  `attr.`/`res.` keys seen in the rows, op by field kind, value with `/api/facets` suggestions), free text, a histogram
  (stacked by severity or status in state colours, drag to zoom, runs in parallel with the rows), the dense table and a
  right-hand drawer (fields, attributes, resource; + filter / − exclude; open trace). Aggregate mode: fn, field, up to 3
  group-bys; table (click a group to see its events) and a chart by the first group (stacked for count/sum, lines
  otherwise, top-N with `other`). Saved queries (per project) save the relative range. A relative range is resolved once
  per run so rows and histogram agree. `/` focuses search, Esc closes the drawer, arrows move through rows.
- Traces (`/traces`): root spans by default (`parent_span_id` absent), with a status histogram; after the list, one
  `/api/traces/errors` lookup marks rows whose trace holds an ERROR span below an OK root; a row opens
  `/traces/:id?ts=` (the time hint is always sent). Trace page: waterfall (`shared/waterfall.ts`: nested by parent,
  orphans as roots, collapse, error outline, per-service `--series-*`), span drawer (fields, attributes, events, links,
  resource), and the trace's logs (`trace_id` eq, over the trace's time ± 1 min).
- Services (`/services`, in the rail after Traces): `/api/services` per window, error rate and log errors link to filtered
  Traces / Explorer.
- States: `Loading`, `Empty`, `ErrorState` (Basin `not_configured` gets its own wording, once per page).
- Shared helpers (vitest): `shared/query/url.ts` (state ↔ URL, queries from state, filter helpers, typed value input),
  `shared/query/fields.ts` (field list, kinds, ops, facet windows), `shared/chart.ts` (dense buckets, stacking, gaps,
  nice and time ticks, zoom), `shared/waterfall.ts`, `shared/colors.ts` (series per key, stable by hash, distinct up to
  5; severity/status tones), `shared/format.ts`. Charts are hand-rolled SVG (`TimeChart`).

## Tail (`shared/query/match.ts`, `worker/lib/tail/`, `worker/tail.ts`, `worker/tail-do.ts`, `src/pages/Tail.tsx`)
- `shared/query/match.ts` evaluates an AST's filters and search on a flattened row with the compiler's semantics (SQL
  nulls, typed json extraction as Basin does it: numeric strings and inf/nan read as numbers, NaN sorts highest,
  "true"/"false" as booleans; code-point string order; timestamps by instant). Shared fixtures
  `shared/query/match.fixtures.ts` run in `match.test.ts`, in `compile.test.ts` (the compiled `filterClauses` on SQLite
  with Basin's functions modelled) and against Basin via `scripts/match-parity.ts`. Add a fixture for any new op.
- One `Tail` object per project (`TAIL.getByName(projectId)`), hibernatable WebSockets; each socket's filter and
  session hash live in its attachment (storage `filter:<id>` if > 2 KB). Logic is `worker/lib/tail/hub.ts` (pure):
  a `Ring` per signal (5 min, 5000 rows, 4 MB JSON; rows kept as object + JSON without `project_id`) and an `Outbox`
  per socket (frames ≤ 250 rows, ≤ 4 unacked, hold ≤ 2000 rows / 2 MB, oldest dropped and reported); matches are
  flushed every 200 ms. Rings are saved to storage (`ring:<signal>:<i>`, ~1 MB chunks) whenever the object settles (a
  first socket, the 30 s alarm, the last close), and reloaded in the constructor. The alarm also closes sockets silent > 75 s (clients ping every 25 s,
  answered by the runtime without waking the object) or whose session ended (close 4401).
- Protocol (`worker/lib/tail/protocol.ts`): client `{type:'filter', seq, query}` (querySchema; logs/spans; no agg),
  `{type:'ack', n}`, text `ping`; server `ready` (seq, replayed), `rows` (seq, n, signal, rows oldest first),
  `lagging` (on), `dropped` (count, total), `error`. A new filter replays up to 1000 matching buffered rows.
- Gate: `tail_state.tail_until` (migration 0006), planned by `planTail` (`worker/lib/tail/gate.ts`, pure, tested). The
  object sets now + 90 s on the first socket and every alarm. When the last socket closes it lingers `TAIL_LINGER_MS`
  (5 min; end in storage `linger`): tail_until = the linger's end, the alarm keeps running (saving the rings), so a
  quick return starts with context; when the linger ends, tail_until 0, rings saved, no alarm. No metrics in the tail. Ingest (`forwardToTail`, `worker/lib/tail/gate.ts`) reads it at most every 10 s per isolate
  and project, then sends the request's sent rows (logs, spans; never metrics) in one RPC in `waitUntil`; errors logged.
- `GET /api/tail?project=` (session 401, foreign `Origin` 403, project 400/404, 426 without upgrade) adds
  `x-tail-project` / `x-tail-session` and hands the request to the object. Route tests use `fakeTail`; vitest aliases
  `cloudflare:workers` to `worker/lib/test-cloudflare-workers.ts`.
- UI `/tail` (`src/lib/tail.ts` `TailClient` + `useTail`; pure helpers `shared/tail.ts`): logs/spans, the Explorer's
  FilterBar, newest on top; scrolling away or Pause holds new rows (≤ 5000) behind "N new · Jump to live"; the page
  keeps 1000; status line with connection state, reconnect countdown (1 s doubling to 30 s, jittered), rate, dropped.
  After a reconnect the replay is de-duplicated against rows on the page. Explorer "Tail this query" ⇄ Tail "Open in
  Explorer" (`tailHref` / `explorerHref` in `shared/query/url.ts`).

## Monitors (`shared/monitors.ts`, `worker/lib/monitors/`, `worker/monitors.ts`, `src/pages/Monitor*.tsx`, `Channels.tsx`)
- Spec (`monitorSpecSchema`): logs or spans, filters, search, agg (any AST fn), optional single `groupBy` (each value
  alerts on its own; the worst `MAX_GROUPS` 20 by value are checked), op gt|gte|lt|lte, threshold, optional `recovery`
  (hysteresis), `windowMs` from `WINDOWS` (histogram bucket sizes 1m–24h), `intervalMs` from `INTERVALS`, optional
  `renotifyMs`, enabled, channelIds. Validated through `querySchema`, fields canonicalised.
- Per group: ok → firing (one alert) → resolved (notice) → ok after `RESOLVED_HOLD_MS`; no value → `no_data` (a notice
  only if an alert is open; the alert stays open). An open alert holds until the value passes `recovery ?? threshold`.
  Counts and sums over nothing are 0; other fns are no data. A known group missing from a result steps with 0/no data
  unless the result was cut at 20; groups that would be ok are forgotten. First seen ok is not an event. Muted: states
  and events move, nothing is sent. A failed query sets the monitor (not its groups) to `error`: nothing flaps or
  re-alerts, and recovery is silent unless a group changes. Editing what a monitor measures resets its groups.
- Cron (`worker/lib/monitors/run.ts`): due = enabled and `next_eval_at <= now`, oldest first, ≤ 50 per run, 5 at a
  time, no new start after 40 s; each is claimed (`next_eval_at` moved to the next interval boundary) before it runs.
  Window `[to − window, to)`, `to` = the minute − `EVAL_LAG_MS` (3 min, the one constant). Basin cost in `query_stats`
  (`monitor`, `monitor_series`). Notices of one evaluation go out as one message per channel in `waitUntil`; email via
  Resend (no key: logged as `[dev] monitor email …`), Slack via the incoming webhook (`formatNotices`; links to the
  Explorer with the query over the window, and the monitor; no secrets). New and edited monitors are due at once.
- API (session; any signed-in user edits monitors, like saved queries; `?project=` on each): `GET|POST /api/monitors`,
  `GET|PUT|DELETE /api/monitors/:id`, `POST /:id/mute` `{forMs?}` (absent = until unmuted) and `/:id/unmute`,
  `POST /:id/test` (evaluates against the current state, saves nothing), `GET /:id/events?limit=&before=`,
  `GET /:id/series?hours=1|3|6|12|24` (buckets = the window, ≤ 360), and for unsaved specs `POST /api/monitors/test`
  and `/series` `{spec, hours}`. Channels: `GET /api/channels` for everyone (name, kind, a summary); admin only
  `/api/admin/channels[/:id[/test]]` (CRUD, send test). Slack URLs must be `https://hooks.slack.com/services/…`; they are
  write-only (reads show `hooks.slack.com/…/••••abcd`; a PUT without a url keeps it).
- UI: list (state, condition, last value, checked, mute), detail (status, value chart with the threshold and recovery
  as dashed lines, per-group table, events), editor (the Explorer's FilterBar and AggControls with one "per" field,
  condition, live preview chart and Test now, channel picker), Channels (admins edit). Explorer "Create monitor".
- Dev: Vite doesn't run crons; trigger one with
  `curl -X POST 'http://localhost:5299/cdn-cgi/local/explorer/api/local/scheduled?worker=houston' -H 'content-type: application/json' -d '{"cron":"* * * * *"}'`.

## Ask (`worker/ask.ts`, `worker/lib/ask/`, `worker/lib/model.ts`, `src/components/AskBar.tsx`, `shared/ask.ts`)
- `runModel(env, { model, messages, tools, toolChoice })` is the only way to call a model: dispatches on the id prefix
  (`@cf/` → the `AI` binding; anything else `ModelError('unsupported_model')`), returns `{ text, toolCalls: [{ name,
  arguments (parsed) }], ms }` from either Workers AI shape (OpenAI-style `choices`, or `{response, tool_calls}`; also
  `<arg_key>/<arg_value>` text some models leak). `AI_MODEL` var picks the model (default in `worker/ask.ts`; see
  `docs/ask-bench.md`).
- `POST /api/query/ask?project=` (session) `{ question ≤ 500, signal?, timeRange?, current?, timeZone? }` →
  `{ query, explanation?, meta }`; the query is not run. 400 bad input, 422 `unanswerable` (`message` is the plain
  reason: the model's own when it refuses, else why validation failed), 429 `rate_limited` (`ASK_RATE_PER_MIN` var,
  default 20 per user, `Retry-After`), 503 `model_unavailable|model_unsupported`.
  Dev mode (`APP_URL` localhost) only: the body may pick `model` (the benchmark).
- Prompt (`worker/lib/ask/prompt.ts`): fields per signal with types and notes, promoted aliases, top values of
  `FACET_FIELDS` and attr/res keys from the newest 100 rows (`context.ts`: `facet_cache` window `24h`, keys under field
  `@keys` window `1h`, fresh from Basin when cold; 5 s budget, whatever isn't ready is left out), now in UTC and the
  user's zone, the current query, two examples. Nothing about the project, user or server.
- `build_query` tool: JSON Schema from zod (`buildQueryArgs`: `queryObject`'s fields, logs|spans, absolute times as ISO
  strings, every property required with explicit nones, `unanswerable`: null or a reason for an off-topic question).
  A reason means 422 at once (no repair). `tidyArgs` drops nones, converts ISO → ms, fixes numeric strings on number
  columns, eq+list → in; then `querySchema`. Invalid: one repair turn with the issues, then 422.
  The model never writes SQL.
- UI: a "Describe what you want to see" box (⌘K / Ctrl K) on the Explorer and Tail. The page's query goes as `current`
  unless nothing is narrowed (then only its range). The answer is a proposal (signal, range, the FilterBar's chips,
  AggControls) edited in place, then Apply (navigates) or Discard / Esc. On the Tail the aggregate is dropped, with a
  note. No "AI" wording.

## Look (`src/theme.css`, `src/index.css`)
daisyUI themes `houston-dark` (default) and `houston-light` on the ember hue 35. The theme switch (`ThemeSwitch`, in the rail
and on the sign-in pages; `src/lib/theme.ts`, `src/store/theme.ts`) is system / light / dark, saved as `hs:theme` in
localStorage; `index.html` applies it before first paint and follows `prefers-color-scheme` while it's system. IBM Plex Sans + JetBrains Mono (`@fontsource-variable`); mono for ids, timestamps, durations, JSON.
Sharp and dense: radius 3px controls / 4px panels and popovers, `.panel` = base-100 with a 1px base-300 border and no
shadow, 13px body, `btn-xs`/`btn-sm`, `input-sm`, `.table-dense` (26px rows, sticky head). The rail (`.rail`, `--rail-*`) is
a deep hue-35 tone. Colour carries meaning only: state colours for severity, `--series-1…5` per service, primary for
actions and selection. Colour literals live only in `src/theme.css`; `shared/theme-contrast.test.ts` holds both themes
to WCAG AA (4.5:1 text, 3:1 controls, focus rings and series) and the series pairwise ΔEok ≥ 0.1. Copy is English, inline (internal tool).
The mark is a tracking dish: `LogoMark` (`src/components/`, `size` prop; ink in `currentColor`, dish and signal in the
`--logo-*` tokens), the same art as `public/logo.svg` and `public/favicon.svg` (ink switches by `prefers-color-scheme`), plus
`public/apple-touch-icon.png`. Sign-in and verify share `AuthFrame`: split form and rail-toned panel, or one panel.

## Basin facts (`docs/basin-spike.md`)
- Metric columns are named `type`, `value`, `count`, `sum`, `min`, `max`: the query compiler double-quotes every identifier.
- Timestamps are stored to the millisecond (finer is truncated); `json` columns take objects and arrays; `null` is
  stored as null (ingest omits absent fields instead).
- Ingest says `committed: N` even when it drops rows (missing required field, bad `ts`) or coerces them (string
  numbers, zone-less times, a JSON string in a `json` column is stored double-encoded). Validate strictly before
  `send()`: `ts` RFC3339 with `Z`, numbers as numbers, `json` fields as objects, no unknown keys; count rejects ourselves.
- The catalog sink can't partition by `project_id` (only Basin's day partition on `__ingest_ts`); one shared table per
  signal. Compaction is catalog-level, 128 MB target.
- Queries: ~2 s p50 / ~5 s p95 (mostly fixed round trip). Always `project_id`, the `ts` window and
  `__ingest_ts >= from − 10 min` (upper bound `to + 60 min`, dropped when `to` is near now); one constant for the margin.
  A margin that's too tight returns nothing, silently. No unwindowed searches (trace lookup ±1 h), prefer `approx_*`.
- `metrics.files_scanned` doesn't count data files; check pruning with `EXPLAIN` (free, shows files and MB).
- Freshness: ~70 s p50 / ~95 s p95 at the 60 s roll; monitor windows end at `now − 3 min`.
- Dev resources: bucket `houston-dev`, streams `logs_v1`, `spans_v1`, `metrics_v1`, each with `<name>_sink` →
  `houston.<name>` and `<name>_pipeline` (made by `basin-setup.ts`). The token is `BASIN_SQL_TOKEN` in `.dev.vars`
  (`CF_ACCOUNT_ID`, `BASIN_BUCKET`, the `DEV_STREAM_*` ids there too).


## Conventions
- Style: no semicolons, single quotes, 2-space indent, terse comments, daisyUI classes.
- Relative imports in `shared/` and `scripts/` end in `.ts`.
- Pure logic goes in `shared/` or `worker/lib/` with vitest tests. Route tests run the real app on the node:sqlite D1
  stand-in (`worker/lib/test-d1.ts`, `worker/lib/test-app.ts`) with the real migrations.
- Tests check structure and behaviour, never copy.
- Schema changes are new numbered files in `migrations/`.
