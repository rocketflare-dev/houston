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
Ingest writes to three Basin streams, each with a catalog sink (an Iceberg table in your bucket) and a pass-through
pipeline: `logs_v1`, `spans_v1` and `metrics_v1`. The schemas and pipeline SQL are in `basin/`. Streams can't change
once created, so a schema change is a new version (`logs_v2`), not an edit.

1. Create an account API token with R2 Storage Edit and Data Catalog Edit (add SQL Read for the later query steps; one
   token can do both). Put it in `.dev.vars` as `BASIN_TOKEN`, or export it. Log wrangler in (`npx wrangler login`).
2. Run the setup. It creates the bucket, enables the catalog with 128 MB compaction, then the streams (Worker binding
   only, no HTTP endpoint), sinks (table `houston.<stream>`, zstd Parquet, 60 s roll) and pipelines. Anything that
   already exists is skipped, so it's safe to re-run; a stream that exists with a different schema stops it.
   ```bash
   node --experimental-strip-types scripts/basin-setup.ts --bucket <your-bucket> --dry-run   # show what it would do
   node --experimental-strip-types scripts/basin-setup.ts --bucket <your-bucket>
   ```
   Options: `--namespace` (default `houston`), `--roll-interval` seconds (default 60), `--compaction-mb` (64/128/256/512).
3. It prints the stream ids. Put them in `wrangler.jsonc` under `pipelines` (bindings `LOGS`, `SPANS`, `METRICS`), then
   `npm run cf-typegen` and deploy.

A sink creates its own table, so the table name must not exist yet. The first rows show up 1–3 minutes after the first
send. In local dev (`npm run dev`) the bindings are stand-ins that accept rows and drop them.

## Sending data
Create a project and a key at `/projects`, then point any OTLP/HTTP exporter at your origin:
- endpoint `https://<your-origin>` (the exporter adds `/v1/logs`, `/v1/traces`, `/v1/metrics`)
- header `Authorization: Bearer <key>` (or `x-api-key: <key>`)
- protobuf or JSON, gzip or not.

## Vars and secrets
- Vars (`wrangler.jsonc`): `APP_URL` (your public origin), `EMAIL_FROM`, `ADMIN_EMAIL` (the first admin; it works once per database).
- Secrets (`wrangler secret put`): `RESEND_API_KEY`. Later: `BASIN_SQL_TOKEN`.
- Setup only (`.dev.vars` or the shell, never deployed): `BASIN_TOKEN`, optionally `BASIN_BUCKET`. They are left out of `.dev.vars.example`, which `cf-typegen` reads for the Worker's `Env`.

## Deploy
`npm run deploy`, then sign in as `ADMIN_EMAIL` and invite the rest of your team.
