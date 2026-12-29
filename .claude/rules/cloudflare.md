---
paths:
  - wrangler.jsonc
  - deploy.example.jsonc
  - vite.config.ts
  - worker/index.ts
  - worker/tail-do.ts
  - worker/worker-configuration.d.ts
  - .dev.vars.example
  - scripts/deploy-config.ts
  - scripts/basin-setup.ts
  - shared/deploy-config.ts
  - basin/**
  - docs/self-host.md
---

# Cloudflare Patterns

## Bindings (`wrangler.jsonc`)
`DB` (D1, `migrations_dir: migrations`), `DATA` (R2, the bucket holding the Basin Catalog, and SQL texts under `sql/`: `worker/lib/sql-texts.ts`), `LOGS` / `SPANS` /
`METRICS` (Basin streams, `pipelines`), `TAIL` (Durable Object, class `Tail` exported from `worker/index.ts`,
SQLite-backed, migration tag `v1`), `AI` (Workers AI), `CACHE` (KV: cube query results,
`worker/lib/cube/kv-cache.ts`; Miniflare's KV in dev), `ASSETS` (the SPA; its headers, the CSP, come from `public/_headers`), `AUTH_LIMIT` / `INGEST_LIMIT` / `ISSUES_LIMIT` / `MCP_LIMIT` (Rate Limiting,
`ratelimits`: `worker/lib/rate-limit.ts`, no limit when missing). Cron `* * * * *` → `scheduled` →
`runMonitors`, `runIssues`, `runPrices` and hourly `pruneMcp`. A path the Worker answers outside `/api` and `/v1` must be in `assets.run_worker_first`
(`/oauth/*`, `/.well-known/*`, `/mcp`), else the SPA does. `nodejs_compat` is on, but `worker/` uses Web APIs only.

## Config: placeholders in git, real values in an overlay
- `wrangler.jsonc` is committed with placeholders only (zero ids, `houston.example.com`, `example.com`). Never commit a
  real account id, database id, stream id, domain or address.
- Production: `deploy.jsonc` (gitignored; template `deploy.example.jsonc`, every `<...>` filled) is laid over
  `wrangler.jsonc` by `npm run deploy:config` (`scripts/deploy-config.ts`, logic in `shared/deploy-config.ts`, tested):
  `vars` merge key by key, any other key replaces whole; it stops on a missing overlay or an unfilled placeholder. The
  result is `wrangler.production.jsonc` (gitignored). `npm run deploy` and `db:migrate:remote` use it; other production
  wrangler commands take `--config wrangler.production.jsonc` (secrets too: `wrangler secret put <NAME> --config …`).
- Dev: `.dev.vars` (gitignored; template `.dev.vars.example`) overrides vars and holds secrets.
- Vars: `APP_URL`, `EMAIL_FROM`, `ADMIN_EMAIL`, `INGEST_MODE`, `ISSUES`, `CF_ACCOUNT_ID`, `BASIN_BUCKET`, `BASIN_NAMESPACE`,
  `AI_MODEL`, `NOTEBOOK_MODEL`, `ASK_RATE_PER_MIN`, `CUBE_CACHE_TTL_S`, `GENAI_PRICES_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_ALLOWED_DOMAINS`, `MAGIC_LINKS_ENABLED`. Secrets:
  `RESEND_API_KEY`, `BASIN_SQL_TOKEN` (SQL Read + R2 read), `GOOGLE_CLIENT_SECRET`. A new one goes in
  `wrangler.jsonc` (with a comment), `.dev.vars.example`, `deploy.example.jsonc` if production must set it, and
  `docs/self-host.md`.
- `npm run cf-typegen` after changing vars or bindings: it regenerates `worker/worker-configuration.d.ts` (commit it)
  from `.dev.vars.example`, not `.dev.vars`, so local-only settings (`DEV_STREAM_*`) stay out of `Env`. Never
  hand-write an `Env` interface.

## Basin streams
- Streams are immutable. A schema change is a new `basin/<name>_v2.*` file set, stream, sink and binding, made by
  `scripts/basin-setup.ts` (which errors when an existing stream's schema differs from its file). `basin/CLAUDE.md`.
- Stream, sink and pipeline names are account-wide: `basin-setup.ts --prefix houston_` gives a second install in the
  same account its own (tables keep their names, they belong to the bucket's catalog).
- Local dev: the stream bindings are stand-ins that accept rows and drop them, unless `.dev.vars` has
  `DEV_STREAM_LOGS|SPANS|METRICS=<32-hex id>`. `vite.config.ts` then binds those real dev streams with `remote: true`
  (dev server only, never `vite build`; edited in place because a returned config would be merged and appended).
  Remote bindings need wrangler logged in. Point them at a dev bucket of your own, never production.
- Dev noise, not a bug: with remote `DEV_STREAM_*` bindings, dev prints bursts of `Error: internal error; reference = …`
  (groups of 3) starting ~2.5 min after the first ingest, even with no traffic. They come from the dev remote-binding
  proxy (each stream call opens an RPC WebSocket session that is never disposed; when it's reaped, outside any
  request, the runtime logs it), so they're in no Worker log or span. Rows still land (checked against Basin SQL) and
  `send()` resolves. Without `DEV_STREAM_*` there are none. A real failed send logs
  `ingest <signal> <project>: send of N rows to <BINDING> failed` and counts as `failed` in `ingest_stats`.

## Durable Object, cron, AI
- `Tail`: one object per project (`TAIL.getByName(projectId)`), hibernatable WebSockets. Vitest aliases
  `cloudflare:workers` to `worker/lib/test-cloudflare-workers.ts` (`vitest.config.ts`, and the parity bundle). A new DO
  class needs a new `migrations` tag.
- Vite dev doesn't run crons: trigger one with the `curl` in the root `CLAUDE.md`. `scheduled` puts the run in
  `waitUntil` and logs failures.
- `AI` is only called through `runModel` (`worker/lib/model.ts`, `worker/lib/ask/CLAUDE.md`). In dev it is a remote
  binding (needs wrangler logged in).

## Deploy
`npm run deploy` = `deploy:config`, then `WRANGLER_CONFIG=wrangler.production.jsonc npm run build` (the Vite plugin
builds from that config), then `wrangler deploy`. `npm run db:migrate:remote` before a deploy that adds a migration.
Full runbook: `docs/self-host.md`.
