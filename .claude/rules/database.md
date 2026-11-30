---
paths:
  - migrations/**
  - worker/lib/**
  - worker/auth/**
  - worker/*.ts
---

# Database Patterns (D1)

## Access
- Plain prepared statements on `env.DB`, no ORM, no query builder: `db.prepare(sql).bind(...).first<T>() | all<T>() |
  run()`. Always `?` placeholders, never values spliced into SQL.
- Several writes that must land together go in one `db.batch([...])` (D1's transaction; there is no `BEGIN`), e.g.
  the `ADMIN_EMAIL` bootstrap, session create, disabling a user.
- D1 access lives in `worker/lib/*.ts` (and `worker/lib/<area>/store.ts`), taking `db: D1Database` and `now` as
  arguments where time matters, so tests can drive them. Route files call these helpers rather than writing SQL inline.
- Only the methods the test stand-in has: `prepare`, `bind`, `first`, `all`, `run`, `batch`. Anything else (`raw`,
  `exec`, `dump`) works on D1 but not in tests; add it to `worker/lib/test-d1.ts` first if you must.
- Basin SQL is a different thing entirely: `worker/lib/query/compile.ts` and drizzle-cube through `worker/lib/cube/`
  write it (`.claude/rules/query.md`). drizzle-orm there is a Basin query builder only, never for D1.

## Schema
- Times are epoch ms (`INTEGER`), named `*_at` (or `day` = UTC midnight ms). Booleans are `INTEGER` 0/1. Ids are
  `TEXT` (random UUIDs), except log-style tables (`query_stats`) with `INTEGER PRIMARY KEY`.
- Secrets are stored as SHA-256 hex only: sessions (`id` = hash of the cookie token), `magic_links.token_hash`,
  `api_keys.key_hash`, `cli_tokens.token_hash`, `cli_logins.device_hash`. Keep a short `prefix` for display.
- Child rows reference their project or user with `ON DELETE CASCADE`.
- A schema change is a new numbered file `migrations/NNNN_<what>.sql` with a comment per table. Never edit an
  applied migration. Apply with `npm run db:migrate:local` / `db:migrate:remote`.
- Retention is done by the code that writes: `alert_events` 90 days, `ask_calls` 30 days, pruned as they're written;
  `query_stats` 30 days, pruned hourly by the cron (`pruneQueryStats`, `worker/lib/basin.ts`: oldest ids first, ≤ 10
  statements of ≤ 5000 rows, each reading only the next 5000 ids, since there is no index on `at`).

## Tables
| Migration | Table | What |
|---|---|---|
| 0001 | `users` | id, email (unique, lowercased), is_admin, disabled_at, created_at, last_seen_at |
| 0001 | `magic_links` | token_hash, email, return_to, expires_at, created_at, used_at |
| 0001 | `sessions` | id (SHA-256 of the cookie token), user_id, expires_at, created_at |
| 0002 | `projects` | id, name, slug (unique). Shared by every signed-in user |
| 0002 | `api_keys` | project_id, name, prefix (10), key_hash, created_at, last_used_at, revoked_at: ingest keys |
| 0003 | `app_state` | key/value facts about the install (`admin_bootstrapped_at`) |
| 0004 | `ingest_stats` | per project, day, signal: requests, accepted, rejected, failed, bytes, sent_bytes (one upsert per request) |
| 0005 | `query_stats` | per Basin query: project (NULL since 0011 = a cross-project cube query), kind, at, ms, bytes/files scanned, rows, error |
| 0005 | `facet_cache` | top values per project + signal + field + window, `computed_at` (5 min) |
| 0005 | `saved_queries` | per project, shared: name, query_json, created_by |
| 0006 | `tail_state` | per project: `tail_until` (ingest forwards to the tail while it's in the future) |
| 0007 | `channels`, `monitors`, `monitor_channels`, `monitor_state`, `monitor_groups`, `alert_events` | `worker/lib/monitors/CLAUDE.md` |
| 0008 | `ask_calls` | user, project, at, model, ms, outcome, error or refusal reason: the Ask rate limit and audit |
| 0009 | `cli_logins` | device_hash, user_code (unique), name, expires_at, user_id + confirmed_at, used_at |
| 0009 | `cli_tokens` | user_id, name, prefix (12), token_hash, last_used_at, expires_at, revoked_at |
| 0011 | `query_stats` (rebuilt) | `project_id` nullable, same FK (ON DELETE CASCADE) and index |
| 0012 | `dashboards` | name, description, project_id (NULL = cross-project; ON DELETE CASCADE), config_json (drizzle-cube), builtin (unique name of houston's own, e.g. `overview`), created_by (ON DELETE SET NULL). Visible to everyone |
| 0012 | `notebooks` | the same without builtin; config_json holds blocks and messages |
| 0013 | `ask_calls` (rebuilt) | `project_id` nullable (a cross-project notebook question), `kind` (`ask` \| `notebook`), `turns`; index on user, kind, at |

## Tests
`worker/lib/test-d1.ts`: `migratedDb()` is an in-memory node:sqlite database with every file in `migrations/` applied
in order; `d1(db)` wraps it in the D1 shape (`batch` runs in `BEGIN`/`COMMIT`). Route tests get it through `testEnv()`
and can seed rows with `t.sqlite.prepare(...).run(...)`. A migration that doesn't run on node:sqlite fails every route
test, which is the point.
