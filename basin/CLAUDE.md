# basin/

Per signal and version: `<name>.schema.json` (the stream's fields, `type`, `required`) and `<name>.pipeline.sql`
(stream → catalog sink, a pass-through `INSERT INTO <name>_sink SELECT * FROM <name>`: rows are flattened and validated
in the Worker). Today `logs_v1`, `spans_v1`, `metrics_v1`, tables `<namespace>.<name>` (namespace `houston`).

## Who reads these
- `scripts/basin-setup.ts` creates, idempotently, the R2 bucket, its Basin Catalog (with compaction), and per signal
  the stream, the sink and the pipeline, then enables snapshot expiration on the catalog (needs the token) and each table (`--snapshot-days` 7,
  `--snapshot-retain` 50; a table that doesn't exist yet is reported and set on the next run). With `--prefix houston_` it prefixes stream, sink and pipeline names (they're
  account-wide) and rewrites them in the SQL; tables keep their names. It prints the stream ids for `deploy.jsonc` (or
  `DEV_STREAM_*` in `.dev.vars`).
- `shared/otlp/schema.ts` imports the schema files: they drive ingest validation (`shared/otlp/validate.ts`) and the
  query AST's `COLUMNS` (`shared/query/ast.ts`).

## Invariants
- **Streams are immutable.** Never edit a `_v1` file. A schema change is a new `<name>_v2.*` file set, stream, sink and
  binding, and `STREAMS` in `schema.ts` moves to it. `basin-setup.ts` errors when an existing stream differs from its
  file.
- The catalog sink can't partition by `project_id` (only Basin's day partition on `__ingest_ts`): one shared table per
  signal, so every query filters by project (`.claude/rules/query.md`). Compaction is catalog-level, 128 MB target.
- Retention is snapshot expiry only (per table: older than 7 days, the last 50 kept), so time travel reaches back about
  a week; rows themselves are never deleted.
- Timestamps are stored to the millisecond (finer is truncated); `json` columns take objects and arrays; `null` is
  stored as null, so ingest omits absent fields instead.
- Metric columns are named `type`, `value`, `count`, `sum`, `min`, `max`: the compiler double-quotes every identifier.

## Dev resources
Dev uses a bucket of your own (`BASIN_BUCKET`, e.g. `houston-dev`) with streams `logs_v1`, `spans_v1`, `metrics_v1`,
each with `<name>_sink` → `houston.<name>` and `<name>_pipeline`, made by `basin-setup.ts`. `.dev.vars` holds
`CF_ACCOUNT_ID`, `BASIN_BUCKET`, `BASIN_SQL_TOKEN` and the `DEV_STREAM_*` ids. Measurements: `docs/basin-spike.md`.
