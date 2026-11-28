# Self-hosting houston

A stub: later steps fill in each section as the features land.

## What you need
- A Cloudflare account with Workers, D1, R2 and Basin.
- A Resend account for sign-in emails (or another sender, with a small change to `worker/email.ts`).

## D1
Create a database and put its id in `wrangler.jsonc` (`d1_databases[0].database_id`), then
`npm run db:migrate:remote`.

## R2
Create a bucket for the data and put its name in `wrangler.jsonc` (`r2_buckets`, binding `DATA`).

## Basin
TODO: catalog, tables and streams for logs, spans and metrics (`scripts/basin-setup.ts`).

## Vars and secrets
- Vars (`wrangler.jsonc`): `APP_URL` (your public origin), `EMAIL_FROM`, `ADMIN_EMAIL` (the first admin; it works once per database).
- Secrets (`wrangler secret put`): `RESEND_API_KEY`. Later: `BASIN_SQL_TOKEN`.

## Deploy
`npm run deploy`, then sign in as `ADMIN_EMAIL` and invite the rest of your team.
