# Self-hosting houston

Everything runs in your own Cloudflare account: one Worker, a D1 database, a KV namespace, an R2 bucket with Basin
streams, Workers AI, and a Resend account for email.

## What you need
- A Cloudflare account on the Workers Paid plan with Workers, D1, KV, R2, Basin and Workers AI. Workers AI needs no
  setup or keys: the `AI` binding reaches it, and the models (`AI_MODEL` for Ask, `NOTEBOOK_MODEL` for notebooks) are
  billed per use on the same account. Both must be Workers AI `@cf/` models with tool calling.
- A Resend account for sign-in links and monitor emails (or another sender, with a small change to `worker/email.ts`).
  Without `RESEND_API_KEY`, production refuses sign-in requests (503 `email_disabled`) and counts every monitor email as
  a failed delivery (logged as `email_disabled`); Slack and Echo channels still work.

## Production config
`wrangler.jsonc` is tracked and holds placeholders only. Your real values (account id, domain, D1 id, stream ids,
vars) go in `deploy.jsonc`, which is gitignored:

1. `cp deploy.example.jsonc deploy.jsonc` and fill in every `<...>` as you go through the steps below.
2. `npm run deploy:config` (run for you by `npm run deploy` and `npm run db:migrate:remote`) lays `deploy.jsonc` over
   `wrangler.jsonc` and writes `wrangler.production.jsonc` (gitignored, don't edit it). `vars` merge key by key, so a
   var added to `wrangler.jsonc` later reaches production with its default; every other key in `deploy.jsonc` replaces
   the whole value. It stops if `deploy.jsonc` is missing or a placeholder is left.
3. `npm run deploy` builds from `wrangler.production.jsonc` (`WRANGLER_CONFIG`, read by `vite.config.ts`) and deploys.
   The vars live in `deploy.jsonc`, so every deploy sets the same ones; secrets aren't touched by a deploy.

For other wrangler commands against production pass `--config wrangler.production.jsonc`.

## D1
`npx wrangler d1 create houston` and put the id in `deploy.jsonc` (`d1_databases[0].database_id`), then
`npm run db:migrate:remote`. Run it again after pulling new files in `migrations/` (0011–0013 add cross-project query
stats, dashboards, notebooks and notebook question logging, 0014 and 0015 issues, 0016 monitor claims); deploy after migrating, never before.
0017 adds the MCP server's sign-in.

### Issues in D1
Errors in the logs and traces that arrive are grouped into issues, kept in D1 with the latest message and stack trace of
each. An error that keeps happening costs about 5 row writes per 10 seconds and Worker isolate however often it
happens, and these limits hold whatever is sent: 20 issues per write, 60 writes a minute per project (`ISSUES_LIMIT`,
below), and 5,000 issues per project, after which known issues keep updating and new ones are skipped (the
Issues page, API and CLI say so). `ISSUES` set to `"off"` in `deploy.jsonc`'s `vars` stops all issue writes; logs and traces are stored as before.

Once an hour the cron deletes hourly counts older than 30 days, and issues, and the versions they were seen in, that
haven't been seen for 90. An issue that never stops takes about 75 KB of counts, and a full project's 5,000 issues up to
50 MB of text. The worst case, 5,000 issues that all happen every hour for a month, is about 380 MB of counts in one
project (a D1 database holds 10 GB), and pruning keeps up with 20 such projects at once. Issue alerts read one row
a minute per project when there is nothing to send.

## KV
`npx wrangler kv namespace create houston-cache` and put the id in `deploy.jsonc` (`kv_namespaces[0].id`, binding
`CACHE`). It caches cube query results (dashboards, notebooks, `houston cube`) by the window's length: a minute for windows up to
an hour, 5 minutes up to a day, an hour beyond (the window is snapped to that step, so a relative range recomputes once
per step), or `CUBE_CACHE_TTL_S` seconds for every window when that is set. An
install upgraded from before dashboards needs this namespace before its next deploy.

## Model prices
The AI page and `houston llm` price model calls from a public list, [LiteLLM's](https://github.com/BerriAI/litellm), which the cron fetches
once a day (about 7 MB when it changed, nothing when it didn't) and in full after each deploy, and cuts down to about 50 KB in D1: the providers' own prices
only, no resellers'. A failed or odd-looking download keeps the last one and is tried again an hour later; the Worker logs
`genai prices: …`. Workers AI prices come from
Cloudflare's own [pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/) instead, fetched at the same times. Models neither has show as unpriced. The requests carry no key and nothing about your
install, but like every request from a Worker they have the `CF-Worker` header that Cloudflare adds, which names the zone.

`GENAI_PRICES_URL` in `deploy.jsonc`'s `vars` names another file in the same format (https, no redirects), or `""` to
fetch nothing (from Cloudflare either), which leaves every call unpriced. A new URL is read within a minute or two of the
deploy. Settings > Model prices in the app lists every price in use and when they were last synced.

## Rate limits
Three Workers Rate Limiting bindings in `wrangler.jsonc` (`ratelimits`), nothing to create: `AUTH_LIMIT` allows 10 sign-in
starts a minute per client IP (`houston login` and the emailed-link request; past it, 429 `rate_limited`), and
`INGEST_LIMIT` 1,000 OTLP requests a minute per API key (429 with `Retry-After: 60`, which exporters retry).
`ISSUES_LIMIT` allows 60 writes of issues a minute per project; past it they are dropped and logged, and the telemetry
is stored all the same. Counts are per Cloudflare location. Their `namespace_id`s (`1001`, `1002`, `1003`) only need to be unique in the account: if another
Worker there uses them, give `deploy.jsonc` a `ratelimits` list of its own (it replaces the whole list; keep every
name; an install that already has such a list must add `ISSUES_LIMIT` to it). Without a binding there is no limit and the Worker logs a warning.

A fourth, `MCP_LIMIT` (`1004`), allows the MCP server's apps 120 tool calls a minute per connection or CLI token, and 120 requests a
minute per client IP on its token routes; `AUTH_LIMIT` also covers `/oauth/authorize`. A `ratelimits` list of your own must have it
too: without `MCP_LIMIT` the MCP server has no limit.

## MCP server
AI clients can connect at `<APP_URL>/mcp` ([mcp.md](mcp.md)). It needs no setup beyond migration 0017, and **it is on by
default**, on a new install and on an upgraded one. Each person approves their own apps, which can do what that person can, except admin changes.
- To turn it off for everyone: Settings > MCP server, or `houston mcp disable`. The switch is in D1, not in `deploy.jsonc`, so a
  deploy doesn't change it.
- Upgrading: run `npm run db:migrate:remote` before the deploy. Without 0017's tables no app can connect, and disabling or
  deleting a user fails.
- claude.ai, Claude Desktop and ChatGPT connect from their vendor's servers, so `APP_URL` must be a public https address. A
  firewall or login proxy in front must let `/mcp`, `/oauth/*` and `/.well-known/*` through.

## Security headers
Every response carries a strict Content-Security-Policy (no inline scripts, nothing loaded from another origin; images
in notebooks and markdown cards from elsewhere show as a link), `X-Content-Type-Options: nosniff` and
`Referrer-Policy: strict-origin-when-cross-origin`: `public/_headers` for the app's files, the Worker for `/api` and
`/v1`. A proxy in front must not strip them.

The session cookie is `__Host-hs_session` (Secure, host-only), so houston must be served over https. Upgrading from a
version that used `hs_session` signs everyone out once.

## R2
The data bucket (binding `DATA`, default `houston-data`) is created by the Basin setup below. Put its name in
`deploy.jsonc` (`r2_buckets` and `vars.BASIN_BUCKET`).

Besides the tables it holds the SQL of the statements your services run, literals removed: one small object per statement
under `sql/<project id>/`, written at ingest and never deleted by houston. Without the `DATA` binding the SQL stays in the
spans instead.

## Basin
Ingest writes to three Basin streams, each with a catalog sink (an Iceberg table in your bucket) and a pass-through
pipeline: `logs_v1`, `spans_v1` and `metrics_v1`. The schemas and pipeline SQL are in `basin/`. Streams can't change
once created, so a schema change is a new version (`logs_v2`), not an edit.

1. Create an account API token with R2 Storage Edit and Data Catalog Edit (add SQL Read for queries; one token can do
   both). Put it in `.dev.vars` as `BASIN_TOKEN`, or export it. Log wrangler in (`npx wrangler login`).
2. Run the setup. It creates the bucket, enables the catalog with 128 MB compaction, then the streams (Worker binding
   only, no HTTP endpoint), sinks (table `houston.<stream>`, zstd Parquet, 60 s roll) and pipelines, and turns on
   snapshot expiration, catalog-wide then per table (snapshots older than 7 days are removed, the last 50 kept; rows are never deleted).
   Anything that already exists is skipped, so it's safe to re-run; a stream that exists with a different schema stops
   it. A table appears only once its sink first writes, so on a new install the script reports the snapshot setting as
   not set yet: run it again after data arrives.
   ```bash
   node --experimental-strip-types scripts/basin-setup.ts --bucket <your-bucket> --dry-run   # show what it would do
   node --experimental-strip-types scripts/basin-setup.ts --bucket <your-bucket>
   ```
   Options: `--prefix` (see below), `--namespace` (default `houston`), `--roll-interval` seconds (default 60),
   `--compaction-mb` (64/128/256/512), `--snapshot-days` (default 7), `--snapshot-retain` (default 50).
3. It prints the stream ids. Put them in `deploy.jsonc` under `pipelines` (bindings `LOGS`, `SPANS`, `METRICS`), then
   deploy.

Stream, sink and pipeline names are account-wide. If one account holds two installs (a dev bucket and production),
give the second its own names with `--prefix`: `--prefix houston_` creates `houston_logs_v1`, `houston_logs_v1_sink` and
`houston_logs_v1_pipeline` (and so on for spans and metrics). Without a prefix the names are the plain ones above. Table
names never take the prefix: a table belongs to its bucket's catalog, so `houston.logs_v1` in the production bucket
doesn't clash with the dev bucket's, and queries always name `<BASIN_NAMESPACE>.logs_v1`.

A sink creates its own table, so the table name must not exist yet. The first rows show up 1–3 minutes after the first
send.

### Real data in local dev
By default `npm run dev` binds stand-ins that accept rows and drop them. To send dev ingest to real streams (a dev
bucket of your own, never production), put the ids `basin-setup.ts` printed in `.dev.vars` (gitignored):
```
DEV_STREAM_LOGS=<logs_v1 stream id>
DEV_STREAM_SPANS=<spans_v1 stream id>
DEV_STREAM_METRICS=<metrics_v1 stream id>
```
`vite.config.ts` reads them only for `vite` dev (not `vite build`) and makes those bindings `remote: true` with the
real ids, so `wrangler.jsonc` keeps its placeholders. Remote bindings need wrangler logged in. Unset a line to go back to
the stand-in for that signal.

Then seed it (the dev server must be running):
```bash
node --experimental-strip-types scripts/seed.ts --setup     # local project "demo" + a key, saved to .seed-key.local
node --experimental-strip-types scripts/seed.ts             # 50k logs, 5k traces, metrics over the last 60 min
node --experimental-strip-types scripts/seed.ts --follow    # a trickle until ^C
node --experimental-strip-types scripts/explain.ts          # EXPLAIN the compiled queries: files planned vs project only
```
Keep seeded ranges to 60 minutes or less: rows are ingested now, and queries only look 60 minutes past a window's end
for late rows, so older backfilled rows only show up in windows that reach to within an hour of the seeding.

## Sending data
Create a project and a key under Settings > Projects (`/settings/projects`), then point any OTLP/HTTP exporter at your origin with the header
`Authorization: Bearer <key>`. [sending-data.md](sending-data.md) has the exporter settings, a Workers setup and some
first monitors.

## Vars and secrets
- Vars (defaults in `wrangler.jsonc`, production values in `deploy.jsonc`): `APP_URL` (your public origin),
  `EMAIL_FROM`, `ADMIN_EMAIL` (the first admin; it works once per database), `INGEST_MODE` (`fire-and-forget`, the
  default, or `await`), `ISSUES` (`on`, the default, or `off`: no grouping of errors into issues), `CF_ACCOUNT_ID`, `BASIN_BUCKET` (the bucket with the catalog) and `BASIN_NAMESPACE` (default
  `houston`) for queries, `AI_MODEL` (the Workers AI `@cf/` model that turns "Describe what you want to see" into a
  query; it needs tool calling, see `docs/ask-bench.md`; uses the `AI` binding, no other keys), `NOTEBOOK_MODEL` (the
  Workers AI model that answers notebook questions with charts; it needs multi-turn tool calling, see
  `docs/notebook-bench.md`), `ASK_RATE_PER_MIN` (questions per user per minute, default 20, for Ask and notebooks
  each), `CUBE_CACHE_TTL_S` (seconds a cube result stays in the `CACHE` KV; empty, the default, = by window length, 1 min to 1 h), `GENAI_PRICES_URL` (above; `""` = off), `GOOGLE_CLIENT_ID` and
  `GOOGLE_ALLOWED_DOMAINS` (Google sign-in, below), `MAGIC_LINKS_ENABLED` (`"false"` turns emailed sign-in links off;
  below). The defaults in `wrangler.jsonc` reach production without an entry in `deploy.jsonc`.
- Secrets (`npx wrangler secret put <NAME> --config wrangler.production.jsonc`, value on stdin): `RESEND_API_KEY`,
  `BASIN_SQL_TOKEN` (an account API token with SQL Read and R2 read; queries answer 503 `not_configured` without it),
  `GOOGLE_CLIENT_SECRET` (optional, Google sign-in).
  Set them once after the first deploy; deploys keep them.
- Setup only (`.dev.vars` or the shell, never deployed): `BASIN_TOKEN`, optionally `BASIN_BUCKET`. They are left out of `.dev.vars.example`, which `cf-typegen` reads for the Worker's `Env`.

## Google sign-in (optional)
Next to magic links, people can sign in with a Google Workspace account on a domain you allow. It is still invite only:
the verified address must belong to an existing, enabled user (or be `ADMIN_EMAIL` before the first admin exists).
1. In Google Cloud, create an OAuth client (type Web application) and register the redirect URIs
   `https://<your origin>/api/auth/google/callback` and, for dev, `http://localhost:5299/api/auth/google/callback`.
2. Put the client id and the allowed domains in `deploy.jsonc` (`vars.GOOGLE_CLIENT_ID`, `vars.GOOGLE_ALLOWED_DOMAINS`,
   comma-separated) and the secret in production:
   `npx wrangler secret put GOOGLE_CLIENT_SECRET --config wrangler.production.jsonc`. For dev, all three go in `.dev.vars`.
3. Deploy. `GET /api/auth/config` answers `{ "google": true }` and `/login` shows "Continue with Google".

Missing any of the three turns it off: the button is hidden and `/api/auth/google/*` 404s. Only Workspace accounts
can sign in: the ID token's `hd` claim and the address's domain must both be on the list, so consumer accounts never
can. The flow is the authorization code with PKCE (S256), `state` and `nonce`; the ID token is checked against Google's
published keys.

## Google only (magic links off)
Set `"MAGIC_LINKS_ENABLED": "false"` in `deploy.jsonc`'s `vars` (default `"true"`; anything but `"false"` is on). Then:
- `POST /api/auth/magic-link` and `/api/auth/magic-link/verify` answer 404, `/login` shows only "Continue with Google",
  and an old emailed link's page says links are disabled.
- Admin invites still create the user; the email has no link that signs in, only `<APP_URL>/login` and "sign in with
  Google". `ADMIN_EMAIL` bootstraps through Google as before.
- `houston login` (the CLI) works unchanged: it is confirmed from a browser session, however that session was made.

Turn Google on first. With both off nobody can sign in: `GET /api/auth/config` answers
`{ "google": false, "magicLinks": false, "warning": "no_sign_in_method" }`, `/login` says no sign-in method is
configured, the Worker logs a warning, and invites are refused (409 `no_sign_in_method`).

## Deploy
`npm run deploy`, then set the secrets (first time only), sign in as `ADMIN_EMAIL` and invite the rest of your team.
With a `routes` entry `{ "pattern": "<hostname>", "custom_domain": true }` in `deploy.jsonc` the first deploy attaches
the custom domain (its zone must be on the same account, with no other record for that hostname).
`deploy.example.jsonc` turns the `workers.dev` and preview URLs off, so the custom domain is the only origin.

The live tail's Durable Object (`TAIL`, class `Tail`) needs no setup: the first deploy creates it from the migration in
`wrangler.jsonc`. Run `npm run db:migrate:remote` after pulling new migrations (the tail uses `tail_state`).

Dashboards and notebooks need no setup beyond the `CACHE` namespace and the migrations: Houston overview is created the
first time dashboards are listed (Home, `/dashboards`, `houston dashboards list`), and notebooks use the `AI` binding.
