# scripts/

Dev, setup and check scripts, run with `node --experimental-strip-types scripts/<name>.ts` (so relative imports end in
`.ts`, and any `worker/` file they load must too). Each starts with a usage comment. Settings come from the shell or
`.dev.vars`. Typechecked by `tsconfig.node.json`; none run in `npm test`.

| Script | What |
|---|---|
| `seed.ts` | `--setup` makes local project "demo" + a key (saved in `.seed-key.local`); then 50k logs, 5k traces and metrics over the last 60 min (from about 600 traces, every candidate kind of the Database page: `DB_PATTERNS`, the session lookup and the stock sync; and the model calls of `LLM_PATTERNS`: cached tokens reported both ways, an agent with tools, embeddings, a reranker, a call recorded twice, a model with no price) (`--logs`, `--traces`, `--minutes`); `--follow [--rate 20]` a trickle. Needs `npm run dev` up |
| `basin-setup.ts` | bucket, catalog, streams, sinks, pipelines from `basin/` (`--bucket`, `--prefix`, `--namespace`), snapshot expiration on the catalog, then per table (`--snapshot-days 7`, `--snapshot-retain 50`); `--dry-run` prints the writes; prints stream ids |
| `explain.ts` | EXPLAINs compiled sample queries (the Database and AI pages' too) against the dev tables: files planned vs the project filter alone (`--project`, `--show-sql`) |
| `match-parity.ts` | runs `shared/query/match.fixtures.ts` through Basin SQL and compares with the fixture and the matcher |
| `ask-bench.ts` | `--models @cf/a,@cf/b [--only 3,7] [--runs 1] [--verbose]`: 28 questions over the demo data scored against expected query shapes (one off-topic, which should be refused), through the dev server as a user it creates in local D1 and deletes; results in `docs/ask-bench.md` |
| `notebook-bench.ts` | `--models @cf/a,@cf/b [--only 3,7] [--range last=24h] [--user a] [--verbose]`: 11 questions to the notebook agent over the dev data, scored on valid tool calls, queries that ran, charts, per-question checks, turns and time; same bench-user pattern (`--user` suffixes it for parallel runs); results in `docs/notebook-bench.md` |
| `gen-otlp.ts` | regenerates `shared/otlp/gen/` (committed) from a pinned opentelemetry-proto tag |
| `deploy-config.ts` | `deploy.jsonc` over `wrangler.jsonc` → `wrangler.production.jsonc` (`npm run deploy:config`) |
| `otel-dogfood.ts` | `@rocketflare/houston-otel` (from `otel/src`) end to end: a Hono request with SQL, a transaction, a gen_ai call and pino logs, then a workflow step in its trace; prints the trace id and ingest's answers (`npm run otel:dogfood`, key from `--key`, `SEED_KEY` or `.seed-key.local`). Needs `npm run dev` up |
| `cli-parity.ts` | the route/command/tool check, bundled with esbuild (`npm run cli:parity`; `--hook` for the edit hook) |
| `spike/` | the original Basin spike (load, freshness, bench, one-off queries); kept for `docs/basin-spike.md` |

## Gotchas
- Keep seeded ranges ≤ 60 min: rows are ingested now, and queries only look 60 min past a window's end for late rows
  (`INGEST_MARGIN`), so older backfilled rows only show up in windows that reach to within an hour of the seeding.
- `seed.ts` needs real dev streams (`DEV_STREAM_*`) to see anything: the stand-ins drop rows.
- `explain.ts`, `match-parity.ts`, `ask-bench.ts` and `notebook-bench.ts` call real services (Basin SQL, Workers AI):
  they need credentials and cost a little. `ask-bench.ts` relies on dev mode letting the body pick `model`,
  `notebook-bench.ts` on the dev-only `X-Houston-Model` header; both wait out 429s.
- Scripts never print a token or key; nothing they write is committed (`.seed-key.local` is gitignored).
