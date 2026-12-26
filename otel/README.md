# @rocketflare/houston-otel

Logs, request spans, outbound HTTP spans, SQL spans and `gen_ai` spans from Cloudflare Workers and Node (22+) to
[houston](https://github.com/rocketflare-dev/houston), all in one trace per request, plus metrics made from them:
request, outbound HTTP, SQL and gen_ai durations, gen_ai tokens and cost. It speaks OTLP/HTTP JSON over `fetch`, has
no runtime dependencies (about 8 KB minified and gzipped for the core), and sends everything after the response: in
`waitUntil` on Workers, in the background (`background: true`) on Node.

```sh
npm i @rocketflare/houston-otel
```

On Workers it needs the `nodejs_compat` compatibility flag: the active span rides `AsyncLocalStorage` from
`node:async_hooks`. On Node see [Node](#node).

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

## Events

```ts
houston.event('order.placed', { 'user.id': user.id, 'order.total': 42.5 })
houston.event('payment.declined', { 'user.id': user.id }, { severity: 'error', message: 'Card declined', error })
```

An event is a named occurrence to count, chart or alert on. It's sent as a log record with an event name, tied to the
active span, and houston's Events page and trace waterfall show it. Options: `severity` (default `info`), `message` (a
line for people; there is no body without one), `error` (adds `exception.*`) and `time`. `minSeverity` never drops an
event. Take names from a fixed set (`noun.verb`) and put ids and values in attributes; keep those under 2,000 bytes in
all, or houston can't filter on them. Prefer `event` to `span.addEvent` in new code: houston can only count events sent
this way, and OpenTelemetry is deprecating the span API.

## Node

A long-lived Node process (Hono on `@hono/node-server`, in Docker or Kubernetes) has no `waitUntil`. Without one,
`run` awaits its export before it settles, which adds a round trip to houston to every response. Pass
`background: true`: each flush is then left pending in the client and the response goes out at once. Make one
client per process and call `shutdown()` before the process exits.

```ts
import { serve } from '@hono/node-server'
import { createHouston, houstonOptionsFromEnv } from '@rocketflare/houston-otel'
import { instrumentFetch } from '@rocketflare/houston-otel/fetch'
import { houstonMiddleware } from '@rocketflare/houston-otel/hono'
import { pinoStream } from '@rocketflare/houston-otel/pino'
import { instrumentPgPool } from '@rocketflare/houston-otel/sql'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Hono } from 'hono'
import pg from 'pg'
import pino from 'pino'

// HOUSTON_OTLP_ENDPOINT, HOUSTON_API_KEY, … from the environment, as on Workers
export const houston = createHouston(houstonOptionsFromEnv(process.env, { serviceName: 'shop-api', background: true }))
instrumentFetch(houston)                                         // a CLIENT span per outbound fetch
export const log = pino({ level: 'info' }, pino.multistream([
  { stream: process.stdout },                                    // your JSON lines, as before
  { level: 'info', stream: pinoStream(houston) },                // and each one to houston, in the request's span
]))
const db = drizzle(instrumentPgPool(houston, new pg.Pool({ connectionString: process.env.DATABASE_URL })))

const app = new Hono()
app.use('*', houstonMiddleware(houston))                         // one SERVER span per request, sent in the background
app.get('/api/orders/:id', async (c) => {
  const order = await db.query.orders.findFirst()                // a CLIENT span per statement
  log.info({ order: order?.id }, 'order read')
  return c.json(order)
})

const server = serve({ fetch: app.fetch, port: 3000 })

// jobs: each tick is one invocation, sent in the background like a request
setInterval(() => houston.run(() => houston.span('job reconcile', reconcile)).catch((e) => log.error(e)), 60_000)

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close()                                               // stop taking requests
    houston.shutdown({ timeoutMs: 5_000 }).finally(() => process.exit(0))
  })
}
```

- **`background: true`.** A `run` with no `waitUntil` (the middleware on Node, `withRequest` or `withScheduled` with
  no usable ctx, `withStep` without one, your own `houston.run(fn)`) hands its flush to the client and settles at
  once. At most `maxPendingFlushes` (16) flushes are in flight; past that a run's records join the backlog (capped
  at `maxQueueSize`) and go with the next flush, so a dead endpoint can't grow memory. Records made outside any
  run (start-up logs) wait in the backlog for the next flush or `shutdown()`. A `waitUntil`, when there is one,
  still wins. It isn't detected from the runtime: say it.
- **`shutdown({ timeoutMs })`.** Sends the backlog and the metrics, then waits for every export in flight, at most
  `timeoutMs` (5000). It never rejects, a second call gets the first one's promise, and its timer never keeps the
  process alive. Close the server first so no request starts after it; the client still works if one does. It's a
  no-op on the disabled client.
- **`pinoStream(houston, { level, omit, messageKey })`** is a destination for pino's Node build: each JSON line
  becomes one record (`level` → severity, `msg` → body, `time`, `err` → `exception.*`, the other fields dotted
  attributes; `pid` and `hostname` are left out unless `omit` says otherwise). pino writes to it synchronously inside
  the log call, so the line carries the active span. Use it as `pino(options, pinoStream(h))` or as one entry of
  `pino.multistream([...])`; other entries may be async (`pino.destination()`, sonic-boom). Never use it as a
  `pino.transport` target: a worker thread has no active span.
- **Resource.** On Node the resource says `telemetry.sdk.language=nodejs` and `process.runtime.*`, not
  `cloud.provider=cloudflare`.

## What it does

- **One invocation at a time.** `houston.run(fn, { waitUntil })` covers a request, a cron tick, a queue batch, a
  workflow step or a Node interval job. What `fn` records stays in memory and goes out when `fn` settles: one POST per
  signal (chunked at 500 records), handed to `waitUntil`, left pending with `background: true`, or else awaited. Records made outside any invocation wait in a capped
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
| `/pino` | `pinoTransmit(houston, { level, omit })` for pino's `browser.transmit` (the browser build a Worker bundle gets); `pinoStream(houston, { level, omit, messageKey })`, a destination for pino's Node build; `fromPinoEvent`, `fromPinoLine` |
| `/sql` | `traceQuery`, `traceTransaction`; `instrumentNeonHttp`, `instrumentPgPool`, `instrumentPgClient`, `instrumentPostgresJs`, `instrumentTransactions`; `redactSql`, `summarizeSql`, `redactErrorMessage`, `serverAddressOf`, `dbErrorAttributes` |
| `/genai` | `traceGenAi`, `recordGenAi`, `genAiSpanSink` (for an existing AI tracer), `genAiAttributes`, `isContentAttribute`, `toHoustonSpan` |
| `/fetch` | `tracedFetch(houston, fetchImpl?, options)`, `instrumentFetch(houston, options)`; `redactUrlPath`, `clientRequestAttributes` |

`hono` and `pino` are optional peer dependencies. Each is imported only by its own entry point. `/pino` imports
neither of pino's builds: you pass it to the logger you make.

### Other handlers

```ts
export default {
  fetch: withRequest(houstonFor, handler),          // without Hono: a SERVER span per request
  scheduled: withScheduled(houstonFor, onCron),     // a `cron <expression>` span per tick
  queue: withQueue(houstonFor, onBatch),            // a CONSUMER `process <queue>` span per batch
}
```

Inside a workflow step, without `tracedStep`, use `step.do('x', () => withStep(h, 'x', fn, { traceparent }))`.

### Outbound HTTP

`tracedFetch(h, fetch?, options)` returns a `fetch` that makes a CLIENT span per call under the active span (none
without one, like SQL). `instrumentFetch(h, options)` wraps `globalThis.fetch` once (a second call keeps the first)
and returns a function that puts the original back. Both work on Workers and Node, and houston's own exports always
bypass them.

```ts
const api = tracedFetch(h, fetch, {
  propagateTo: ['orders.internal.example.com', '.svc.example.com'],   // traceparent only to these hosts
  ignore: ['.health.example.com'],                                     // or (url, method) => boolean
  route: (url) => (url.pathname.startsWith('/v1/charges/') ? '/v1/charges/{id}' : undefined),
})
```

- Spans are named `<METHOD> <host>`, or `<METHOD> <route>` when `route` gives a template (also `url.template`).
  Attributes: `http.request.method`, `server.address`, `server.port` (when not the scheme's default), `url.scheme`,
  `url.full` and `http.response.status_code`.
- `url.full` never has userinfo, a query string or a fragment, and id-looking path segments (numbers, uuids, long
  hex, emails, long tokens with digits) become `{id}` (`redactUrlPath`). `redactPath: false` keeps the path as is;
  a function replaces the rule. Request and response headers and bodies are never read, so `Authorization` and
  cookies never leave.
- A status ≥ 500 or a throw (abort, timeout, network error) sets ERROR and `error.type` (the status, or the error's
  name, e.g. `AbortError`); the error is rethrown untouched.
- `traceparent` is sent only to hosts in `propagateTo` (an exact host, `.example.com` for it and its subdomains, or
  a RegExp on the host). Default none: third parties never see your trace ids.
- The span ends when the response headers arrive: a streamed body's download isn't in its duration.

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

houston takes `db.query.text` out of the span when it arrives and keeps it once per statement
([Sending data](https://github.com/rocketflare-dev/houston/blob/main/docs/sending-data.md#sql)). A batch with a lot of SQL in it goes out as several requests.

### AI

`traceGenAi` and `recordGenAi` make CLIENT spans named `<operation> <model>` under the active span. Their attributes
are `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`,
`gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` and `gen_ai.response.finish_reasons`, plus `error.type` on
failure.

If your app already has an AI tracer, `genAiSpanSink(h)` takes its finished spans and sends them with content stripped.
Each foreign root span becomes a child of the request span, so the calls sit inside the request's trace. Make the sink
once per invocation, or pass `parent`.

### Metrics

Every request, outbound call, SQL statement and gen_ai call the client traces is also counted, by OTel semantic-convention names:

| Metric | Type | Unit | Attributes |
| --- | --- | --- | --- |
| `http.server.request.duration` | histogram | `s` | `http.request.method`, `http.route` (the route template, never the path), `http.response.status_code`, `error.type` |
| `http.client.request.duration` | histogram | `s` | `http.request.method`, `server.address`, `server.port`, `http.response.status_code`, `error.type` (never the path) |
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
- **Cost.** Input, output and cached tokens at list prices (USD per 1M tokens) from a small built-in table
  (`DEFAULT_GEN_AI_PRICING`, dated in the source) of popular hosted and Workers AI models. Model ids match exactly,
  then without a provider prefix or a version or date suffix (`claude-sonnet-4-5-20250929` → `claude-sonnet-4-5`). An
  unknown model records tokens but no cost. Pass your own prices, which win:

  ```ts
  createHouston({ ...options, genAiPricing: { 'my-model': { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.6 } } })
  ```

  Cached tokens are read from `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens` (set
  them in `attributes`). Input tokens at least as many as the cached ones are taken to include them, fewer to leave them out.
  Cached tokens of a model without a `cacheRead` or `cacheWrite` price are left out of the cost, never billed at another
  price, so your own entry for a model needs them too.

- **Off.** `metrics: false` or `HOUSTON_METRICS=false` records and sends none; logs and spans are unaffected.

## What's sent, and what never is

| Sent | Never sent |
| --- | --- |
| Log records and events: body, event name, severity, attributes, trace and span ids | SQL parameter values: they're never read |
| Spans: names, timings, status, the attributes above | Literals inlined in SQL: strings, numbers and dollar-quoted bodies become `?`; comments are dropped |
| `db.query.text` with placeholders, capped at 32,768 chars (`queryText: false` or `HOUSTON_DB_QUERY_TEXT=false` turns it off) | An ORM's `params:` line in an error message or stack, wherever the error is recorded |
| Exception type, message and (outside `/sql`) stack | Prompts, completions, tool arguments and results: content-looking keys are dropped and foreign events are never forwarded |
| Outbound calls: method, host, port, scheme, the path with ids as `{id}`, status | A URL's userinfo, query string or fragment; request or response headers (`Authorization`, cookies) and bodies; `traceparent` to a host not in `propagateTo` |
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
`maxQueueSize` (5000), `timeoutMs` (10 000), `metrics` (true), `metricsIntervalMs` (10 000), `genAiPricing`,
`background` (false; [Node](#node)), `maxPendingFlushes` (16), `fetch` and `onExportError` (told the signal: `logs`, `traces` or `metrics`). Don't log through houston from
`onExportError`: the line would come back to it.

## Notes

- Worker time only advances on I/O, so a CPU-only span can show zero duration.
- A streaming body that outlives the handler isn't inside the request span. Its records go out with the next flush.
- Tagged-template calls (`` sql`…` ``) on neon and postgres.js aren't traced. Drizzle doesn't use them.

## Licence

MIT
