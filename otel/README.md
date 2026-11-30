# @rocketflare/houston-otel

Logs, request spans, SQL spans and `gen_ai` spans from Cloudflare Workers to
[houston](https://github.com/rocketflare-dev/houston), all in one trace per request, plus metrics made from them:
request, SQL and gen_ai durations, gen_ai tokens and cost. It speaks OTLP/HTTP JSON over `fetch`, has no runtime
dependencies (about 8 KB minified and gzipped for the core), and sends everything in `waitUntil` after the response.

```sh
npm i @rocketflare/houston-otel
```

Needs the `nodejs_compat` compatibility flag: the active span rides `AsyncLocalStorage` from `node:async_hooks`.

## Quick start (Hono on Workers)

```jsonc
// wrangler.jsonc
"compatibility_flags": ["nodejs_compat"],
"vars": { "HOUSTON_OTLP_ENDPOINT": "https://houston.example.com", "HOUSTON_SERVICE_NAME": "shop-api" }
// then: wrangler secret put HOUSTON_API_KEY   (an ingest key from houston's Settings > Projects)
```

```ts
import { createHouston, houstonOptionsFromEnv, tracedStep, withStep } from '@rocketflare/houston-otel'
import { houstonMiddleware } from '@rocketflare/houston-otel/hono'
import { pinoTransmit } from '@rocketflare/houston-otel/pino'
import { instrumentNeonHttp } from '@rocketflare/houston-otel/sql'
import { traceGenAi } from '@rocketflare/houston-otel/genai'
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { Hono } from 'hono'
import pino from 'pino'

let houston: ReturnType<typeof createHouston> | undefined
const houstonFor = (env: Env) => (houston ??= createHouston(houstonOptionsFromEnv(env, { environment: env.APP_ENV })))

const app = new Hono<{ Bindings: Env }>()
app.use('*', houstonMiddleware((c) => houstonFor(c.env)))   // one SERVER span per request, flushed in waitUntil

app.get('/api/orders/:id', async (c) => {
  const h = houstonFor(c.env)
  const log = pino({ browser: { asObject: true, transmit: pinoTransmit(h) } })
  const db = drizzle(instrumentNeonHttp(h, neon(c.env.DATABASE_URL)))   // a CLIENT span per statement
  const order = await db.query.orders.findFirst()
  const reply = await traceGenAi(h, { provider: 'anthropic', model: 'model-a' }, () => callModel(order),
    (r) => ({ inputTokens: r.usage.input, outputTokens: r.usage.output, finishReasons: [r.stop] }))
  log.info({ order: order?.id }, 'summarised')
  await c.env.SUMMARY.create({ params: { id: order?.id, traceparent: h.traceparent() } })   // a Workflow
  return c.json(reply)
})
export default app
```

In the Workflow, each step is its own invocation in the request's trace:

```ts
async run(event, step) {
  const s = tracedStep(houstonFor(this.env), step, { traceparent: event.payload.traceparent })
  await s.do('notify', async () => { /* logs and SQL here land under `step notify` */ })
}
```

Leave `HOUSTON_API_KEY` unset (or set `HOUSTON_ENABLED=false`) and every call is a no-op that never fetches.

## What it does

- **One invocation at a time.** `houston.run(fn, { waitUntil })` covers a request, a cron tick, a queue batch or a
  workflow step. What `fn` records stays in memory and goes out when `fn` settles: one POST per signal (chunked at 500
  records), handed to `waitUntil`, or awaited when there's none. Records made outside any invocation wait in a capped
  backlog for the next flush.
- **Never in your way.** Export never throws or rejects. Network errors, timeouts (10 s) and non-2xx answers go to
  `onExportError`, and the records are dropped. Memory is capped at `maxQueueSize` (5000) records per invocation.
- **Correlated.** `houston.log.*`, pino lines and child spans anywhere below a span carry its trace and span id. An
  incoming `traceparent` is continued, and `houston.traceparent()` gives you one to pass on.
- **Metrics without extra code.** The spans above also feed a small in-isolate aggregator (below), exported to
  `/v1/metrics` with the same flush.
- **The names houston promotes.** The resource has `service.name`, `service.version` and
  `deployment.environment.name`. Request spans have `http.request.method`, `http.route` and `http.response.status_code`,
  so houston filters, groups and alerts on them cheaply.

### Entry points

| Import | What |
| --- | --- |
| `@rocketflare/houston-otel` | `createHouston`, `houstonOptionsFromEnv`, `disabledHouston`; `withRequest`, `withScheduled`, `withQueue`, `withStep`, `tracedStep`; `traceparent` helpers; the OTLP encoders; `INSTRUMENTS`, `DEFAULT_GEN_AI_PRICING`, `normaliseModel` |
| `/hono` | `houstonMiddleware(houston \| (c) => houston, { logErrors, ignore, attributes })`, `routeOf(c)` |
| `/pino` | `pinoTransmit(houston, { level, omit })` for pino's `browser.transmit` (the browser build a Worker bundle gets); `fromPinoEvent` |
| `/sql` | `traceQuery`, `traceTransaction`; `instrumentNeonHttp`, `instrumentPgPool`, `instrumentPgClient`, `instrumentPostgresJs`, `instrumentTransactions`; `redactSql`, `summarizeSql`, `redactErrorMessage`, `serverAddressOf`, `dbErrorAttributes` |
| `/genai` | `traceGenAi`, `recordGenAi`, `genAiSpanSink` (for an existing AI tracer), `genAiAttributes`, `isContentAttribute`, `toHoustonSpan` |

`hono` and `pino` are optional peer dependencies. Each is imported only by its own entry point.

### Other handlers

```ts
export default {
  fetch: withRequest(houstonFor, handler),          // without Hono: a SERVER span per request
  scheduled: withScheduled(houstonFor, onCron),     // a `cron <expression>` span per tick
  queue: withQueue(houstonFor, onBatch),            // a CONSUMER `process <queue>` span per batch
}
```

Inside a workflow step, without `tracedStep`, use `step.do('x', () => withStep(h, 'x', fn, { traceparent }))`.

### SQL

Each adapter wraps the driver's own query function, so the span times the real round trip. Drizzle's logger sees the
SQL but not how long it took. Wrap the client before you hand it to Drizzle.

| Driver | Adapter | Transactions |
| --- | --- | --- |
| `neon()` HTTP (`drizzle-orm/neon-http`) | `instrumentNeonHttp(h, sql)` | `sql.transaction([...])` (Drizzle's `db.batch`) is one span |
| Neon `Pool` (`drizzle-orm/neon-serverless`), node-postgres | `instrumentPgPool(h, pool)` | `BEGIN` … `COMMIT` on a pooled client is one span |
| Neon `Client`, a pg `Client` | `instrumentPgClient(h, client)` | the same |
| postgres.js (`drizzle-orm/postgres-js`) | `instrumentPostgresJs(h, sql)` | `sql.begin(...)` is one span |
| anything else | `traceQuery(h, { text, system }, run)`, `instrumentTransactions(h, db)` | `db.transaction` is one span |

Spans are named `<operation> <table>` (`SELECT orders`). They have `db.system.name`, `db.operation.name`,
`db.collection.name`, `db.query.summary`, `db.query.text`, `db.response.returned_rows` and `server.address`. A failure
sets status ERROR, adds `error.type` and `db.response.status_code` (the SQLSTATE), and records an `exception` event
with a redacted message and no stack.

`BEGIN`, `COMMIT`, `ROLLBACK` and savepoints get no span. Settings (`SET`, `RESET`, `set_config(…)`, role switches)
don't either. Their names, never their values, go in `db.transaction.settings` on the enclosing transaction, or in
`db.settings` on the next statement (`noise: 'fold'`, the default). `noise: 'skip'` drops them and `noise: 'span'`
traces them.

### AI

`traceGenAi` and `recordGenAi` make CLIENT spans named `<operation> <model>` under the active span. Their attributes
are `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`,
`gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` and `gen_ai.response.finish_reasons`, plus `error.type` on
failure.

If your app already has an AI tracer, `genAiSpanSink(h)` takes its finished spans and sends them with content stripped.
Each foreign root span becomes a child of the request span, so the calls sit inside the request's trace. Make the sink
once per invocation, or pass `parent`.

### Metrics

Every request, SQL statement and gen_ai call the client traces is also counted, by OTel semantic-convention names:

| Metric | Type | Unit | Attributes |
| --- | --- | --- | --- |
| `http.server.request.duration` | histogram | `s` | `http.request.method`, `http.route` (the route template, never the path), `http.response.status_code`, `error.type` |
| `db.client.operation.duration` | histogram | `s` | `db.system.name`, `db.operation.name`, `db.collection.name`, `error.type` |
| `gen_ai.client.operation.duration` | histogram | `s` | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `error.type` |
| `gen_ai.client.token.usage` | histogram | `{token}` | the gen_ai ones without `error.type`, plus `gen_ai.token.type` (`input` or `output`) |
| `houston.gen_ai.cost` | sum (monotonic) | `USD` | the gen_ai ones without `error.type`, only when the model's price is known |

- **Delta, per isolate.** Values are aggregated in memory and sent with delta temporality and the semconv default
  buckets. The first flush in an isolate sends them at once (so a Worker that serves one request still reports), then
  at most every `metricsIntervalMs` (10 s), at the end of an invocation, in its `waitUntil`. `houston.flush()` sends
  them now. What an isolate holds when it's evicted is lost: at most one interval.
- **Bounded.** Each metric keeps up to 200 attribute sets per interval; the rest are counted under one
  `otel.metric.overflow=true` set.
- **Cost.** Input and output tokens at list prices (USD per 1M tokens) from a small built-in table
  (`DEFAULT_GEN_AI_PRICING`, dated in the source) of popular hosted and Workers AI models. Model ids match exactly,
  then without a provider prefix or a version or date suffix (`claude-sonnet-4-5-20250929` → `claude-sonnet-4-5`). An
  unknown model records tokens but no cost. Pass your own prices, which win:

  ```ts
  createHouston({ ...options, genAiPricing: { 'my-model': { input: 0.5, output: 1.5 } } })
  ```

- **Off.** `metrics: false` or `HOUSTON_METRICS=false` records and sends none; logs and spans are unaffected.

## What's sent, and what never is

| Sent | Never sent |
| --- | --- |
| Log records: body, severity, attributes, trace and span ids | SQL parameter values: they're never read |
| Spans: names, timings, status, the attributes above | Literals inlined in SQL: strings, numbers and dollar-quoted bodies become `?`; comments are dropped |
| `db.query.text` with placeholders, capped at 2048 chars (`queryText: false` or `HOUSTON_DB_QUERY_TEXT=false` turns it off) | An ORM's `params:` line in an error message or stack, wherever the error is recorded |
| Exception type, message and (outside `/sql`) stack | Prompts, completions, tool arguments and results: content-looking keys are dropped and foreign events are never forwarded |
| Metrics: counts, sums and buckets by the attributes in the table above | Query text, URL paths or any span attribute not in that table, in a metric |
| `server.address` as a host name | Connection-string credentials, paths or query strings |

## Configuration

`houstonOptionsFromEnv(env, defaults)` reads:

| Variable | |
| --- | --- |
| `HOUSTON_OTLP_ENDPOINT` | houston's origin. `/v1/logs`, `/v1/traces` and `/v1/metrics` are appended |
| `HOUSTON_API_KEY` | an ingest key (secret). Unset means off |
| `HOUSTON_ENABLED` | `false`, `0` or `off` turns it off with both set |
| `HOUSTON_SERVICE_NAME` | `service.name` (default `defaults.serviceName`, else `unknown_service`) |
| `HOUSTON_SERVICE_VERSION` | `service.version` (falls back to a `CF_VERSION_METADATA` binding's id) |
| `HOUSTON_ENVIRONMENT` | `deployment.environment.name` |
| `HOUSTON_DB_QUERY_TEXT` | `false` keeps `db.query.text` out of SQL spans |
| `HOUSTON_METRICS` | `false` turns metrics off |

`createHouston(options)` also takes `resource` (extra resource attributes), `minSeverity`, `maxBatchSize` (500),
`maxQueueSize` (5000), `timeoutMs` (10 000), `metrics` (true), `metricsIntervalMs` (10 000), `genAiPricing`, `fetch`
and `onExportError` (told the signal: `logs`, `traces` or `metrics`). Don't log through houston from
`onExportError`: the line would come back to it.

## Notes

- Worker time only advances on I/O, so a CPU-only span can show zero duration.
- A streaming body that outlives the handler isn't inside the request span. Its records go out with the next flush.
- Tagged-template calls (`` sql`…` ``) on neon and postgres.js aren't traced. Drizzle doesn't use them.

## Licence

MIT
