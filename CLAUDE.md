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
Bindings: `DB` (D1), `DATA` (R2), `AI`, `ASSETS`, Basin streams `LOGS`, `SPANS`, `METRICS`; cron `* * * * *` (no-op
`scheduled` until monitors). A later step adds the `TAIL` Durable Object.

## Commands
- `npm run dev` (= `npx vite --port 5299`). Sign-in links follow the request's port and are logged to the console.
- `npm test` (vitest: `shared/**`, `worker/lib/**`), `npx tsc -b` (app, worker and node tsconfigs), `npm run build`.
- `npm run db:migrate:local` / `db:migrate:remote`; `npm run cf-typegen` after changing vars or bindings (reads
  `.dev.vars.example`, not `.dev.vars`, so local-only settings stay out of `Env`).
- `node --experimental-strip-types scripts/gen-otlp.ts` regenerates `shared/otlp/gen/` (committed) from a pinned
  opentelemetry-proto tag; `scripts/basin-setup.ts` creates the Basin resources (`docs/self-host.md`).
- `npm run deploy` (build + `wrangler deploy`).

## URL layout
- SPA, hand-rolled router (`src/lib/router.ts`, `navigate()`, `onLinkClick` for `<a>`): `/` Explorer, `/traces`, `/tail`,
  `/monitors`, `/projects`, `/projects/:slug` (settings and keys; admin only, like `/admin/users`, others are sent to `/`), `/admin/users`, `/login`, `/auth/verify`.
  Explorer, Traces, Tail and Monitors are placeholders until their steps.
- `/api/*` Hono. Public: `/api/auth/*`. Everything else needs a session; `/api/admin/*` 404s for non-admins.
  Writes with a foreign `Origin` are refused (`crossOriginWrite`).

## Data model (`migrations/`)
Times are epoch ms. `users` (id, email unique lowercased, is_admin, disabled_at, created_at, last_seen_at),
`magic_links` (token_hash, email, return_to, expires_at, used_at), `sessions` (id = SHA-256 of the cookie token),
`projects` (id, name, slug unique), `api_keys` (project_id, name, prefix, key_hash SHA-256, last_used_at, revoked_at).
Projects are shared by every signed-in user (one team). `ingest_stats` (project_id, day = UTC midnight ms, signal;
requests, accepted, rejected, failed, bytes, sent_bytes): one upsert per ingest request.

## Auth (`worker/auth/`, `worker/lib/magic-links.ts`, `worker/lib/users.ts`)
Magic links only, via Resend: single use, 15 min, confirmed by a POST from the verify page (a button) so link scanners
can't use them. Invite only: `POST /api/auth/magic-link` gives every valid address the same `{ ok: true }`; a link is
only issued to an existing, enabled user, sent after the response (`waitUntil`) so timing doesn't tell, and a repeat
within 60 s is silently dropped (no 429, which would tell too). Dev (`APP_URL` localhost) without `RESEND_API_KEY` logs the
link; production without it answers 503 `email_disabled`. `ADMIN_EMAIL` bootstraps the first admin, once: the first time it
requests a link it is upserted with `is_admin = 1` and `app_state.admin_bootstrapped_at` is set (same transaction); after that
the address is ordinary (demoted, disabled or deleted, it gets nothing back). Session cookie `hs_session` (30 days, sliding),
`requireUser` / `requireAdmin`, `safeReturnTo`, `appOrigin` (request origin in dev, `APP_URL` in prod).
Admin (`worker/admin.ts`): list, invite (creates the user, sends a link), make/remove admin, disable (sets `disabled_at`,
deletes sessions and links), enable, delete. The last enabled admin can't be demoted, disabled or deleted (409 `last_admin`).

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
  503 send failed).
- Pipeline: `decode.ts` (generated `@bufbuild/protobuf` types in `gen/`; JSON hex ids rewritten to base64 first) →
  `flatten.ts` (one row per log record, span, metric point) → `validate.ts` against `basin/<stream>.schema.json`
  (`schema.ts`) → `batch.ts` (≤ 5 MB JSON per `send()`, rows > 1 MB refused) → `send()`, awaited before answering.
  If any send throws: 503 `UNAVAILABLE` with `Retry-After`, rows counted as `failed`, and the exporter retries the whole
  request (rows from batches that went through arrive twice). The `ingest_stats` upsert runs in `waitUntil`.
- Rows: all have `project_id`, `ts` (RFC3339 `Z`, ms), `service` (`unknown_service` if none), `env`, `host`,
  `service_version`, `scope`, `resource`, `attributes` (flat objects keyed by attribute name, minus promoted keys).
  `logs_v1`: `severity` (TRACE…FATAL or UNSPECIFIED), `severity_number`, `severity_text`, `body` (string, 32k cap),
  `event_name`, `trace_id`, `span_id`, `http_*`. `spans_v1`: `trace_id`, `span_id`, `parent_span_id`, `name`, `kind`,
  `duration_ns`, `status`, `status_message`, `http_*`, `events`, `links` (arrays). `metrics_v1`: `name`, `type`
  (gauge, sum, histogram, exp_histogram, summary), `unit`, `description`, `start_ts`, `temporality`, `monotonic`,
  `value` (gauge/sum), `count`/`sum`/`min`/`max`, `buckets` (histogram `{bounds, counts}`, exp
  `{scale, zero_count, zero_threshold, positive, negative}`, summary `{quantiles: [{q, v}]}`); no exemplars.
- Semconv: old and new names, new wins: `http.request.method`/`http.method`, `http.response.status_code`/
  `http.status_code`, `deployment.environment.name`/`deployment.environment`, `http.route`, `service.*`, `host.name`.
  A key is removed from `attributes`/`resource` only when its value made it into the column.
- Ids are lowercase hex; all-zero or wrong-length ids are dropped (a span without ids or start time is rejected).
- Streams are immutable: a schema change is a new `_v2` file set, stream, sink and binding. Local dev bindings are
  stand-ins that drop rows; dev mode logs a line per request instead.

## Look (`src/theme.css`, `src/index.css`)
daisyUI themes `houston-dark` (default) and `houston-light` on the ember hue 35; `index.html` picks by
`prefers-color-scheme`. IBM Plex Sans + JetBrains Mono (`@fontsource-variable`); mono for ids, timestamps, durations, JSON.
Sharp and dense: radius 3px controls / 4px panels and popovers, `.panel` = base-100 with a 1px base-300 border and no
shadow, 13px body, `btn-xs`/`btn-sm`, `input-sm`, `.table-dense` (26px rows, sticky head). The rail (`.rail`, `--rail-*`) is
a deep hue-35 tone. Colour carries meaning only: state colours for severity, `--series-1…5` per service, primary for
actions and selection. Colour literals live only in `src/theme.css`; `shared/theme-contrast.test.ts` holds both themes
to WCAG AA (4.5:1 text, 3:1 controls, focus rings and series). Copy is English, inline (internal tool).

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
- Dev resources: bucket `houston-dev`, stream `logs_v1`, sink `logs_v1_sink` → `houston.logs_v1`. The token is
  `BASIN_SQL_TOKEN` in `.dev.vars` (`CF_ACCOUNT_ID` there too).

## Conventions
- Style: no semicolons, single quotes, 2-space indent, terse comments, daisyUI classes.
- Relative imports in `shared/` and `scripts/` end in `.ts`.
- Pure logic goes in `shared/` or `worker/lib/` with vitest tests. Route tests run the real app on the node:sqlite D1
  stand-in (`worker/lib/test-d1.ts`, `worker/lib/test-app.ts`) with the real migrations.
- Tests check structure and behaviour, never copy.
- Schema changes are new numbered files in `migrations/`.
