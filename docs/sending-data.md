# Sending data

houston takes OpenTelemetry over OTLP/HTTP. Anything that can export OTLP/HTTP can send to it: an OpenTelemetry SDK, a
Collector, or a Worker.

First create a project and an API key under Settings > Projects (`/settings/projects`, admins only). The key is shown once.

## Endpoint and headers

| | |
| --- | --- |
| Base URL | `https://<your-origin>` |
| Paths | `/v1/logs`, `/v1/traces`, `/v1/metrics` |
| Auth | `Authorization: Bearer <key>`, or `x-api-key: <key>` |
| Body | `application/x-protobuf` or `application/json`, plain or `Content-Encoding: gzip`, up to 8 MB |

Rows that don't fit the schema are dropped and counted in the response's `partialSuccess`. The rest are stored. A bad
or revoked key gets a 401, and a body that can't be read a 400.

Limits:
- Each attribute list (a record's, a span's, a resource's, an event's, a map value) keeps its first 256 entries, and a
  value nested more than 8 arrays or maps deep is cut to `null` at that depth. The row is still stored; the response's
  `partialSuccess.errorMessage` says how many were dropped or cut (with nothing rejected, that is a warning).
- 1,000 requests a minute per API key (per Cloudflare location, when the install has the `INGEST_LIMIT` binding).
  Past it the answer is 429 with `Retry-After: 60`, which OTLP exporters retry. Batch, or use one key per service. Logs and spans show up in Tail at once and in search a minute or two later.

Set `service.name` on every service. Services, colours and most filters key off it.

## OpenTelemetry SDKs

The standard environment variables work in every language SDK:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://<your-origin>
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf          # or http/json
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<key>
OTEL_SERVICE_NAME=checkout
OTEL_RESOURCE_ATTRIBUTES=deployment.environment=production
```

The SDK adds `/v1/traces`, `/v1/logs` and `/v1/metrics` to the base endpoint. If you set a per-signal variable such as
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, give it the full URL, path included. gRPC (`grpc`, port 4317) is not supported.

## OpenTelemetry Collector

Use the `otlphttp` exporter:

```yaml
exporters:
  otlphttp/houston:
    endpoint: https://<your-origin>
    encoding: proto            # or json
    compression: gzip
    headers:
      Authorization: Bearer ${env:HOUSTON_KEY}

service:
  pipelines:
    traces:  { receivers: [otlp], processors: [batch], exporters: [otlphttp/houston] }
    logs:    { receivers: [otlp], processors: [batch], exporters: [otlphttp/houston] }
    metrics: { receivers: [otlp], processors: [batch], exporters: [otlphttp/houston] }
```

## Events

An event is a named thing that happened: `order.placed`, `signup.completed`, `deployment.finished`. In OpenTelemetry it
is a log record with an event name (`LogRecord.event_name`), so it goes to `/v1/logs` with everything else, carries the
active trace and span ids, and is stored with the logs. The Events page lists every name; one event's page counts it
over time, breaks it down by any attribute and counts its unique users. The trace waterfall marks it at its moment.

```ts
houston.event('order.placed', { 'user.id': user.id, 'order.total': 42.5, plan: 'pro' })   // the Workers and Node client
```

From another SDK, set the event name on a log record. Where the SDK can't, an `event.name` or `otel.event.name`
attribute works too: houston moves it into the field (rows stored before that existed keep it as an attribute, so an
`event_name` filter doesn't find them).

- **Which signal?** Something with a duration is a span. A fact about the whole operation is an attribute on its span.
  A moment you will count, chart or alert on is an event. A line to read while debugging is a plain log.
- **Names** come from a fixed set, `noun.verb`. Never put an id or a value in one: those are attributes.
- **Who**: send `user.id` and `session.id` and houston shows unique counts of them. Use opaque ids, not email addresses.
- **Keep it small.** An event whose attributes are over 2,000 bytes of JSON is stored and shown, but filters and
  breakdowns on its attributes don't see it.
- **Span events** (`span.addEvent`, `recordException`) stay on their span: the waterfall shows them, the Events page
  doesn't count them. OpenTelemetry is deprecating that API in favour of events as logs, so use those in new code.

### SQL
A span's `db.query.text` (or the older `db.statement`) is taken out of the span as it arrives, so a long statement never
makes the span's other attributes unsearchable. houston replaces its literals with `?`, keeps that text once in the data
bucket, up to 64 KB, and puts a hash in the span: `houston.db.query_hash`. Statements that differ only in their literals or
in the length of a value list (`IN (…)`, multi-row `VALUES`) share a hash. The app shows the SQL when you open a span, and
`houston db query <hash>` prints it. Search by `db.query.summary`, `db.collection.name`, `db.operation.name` or the hash:
words inside the SQL can't be searched. `houston db candidates` says what to optimise ([the CLI](cli.md#database)); it also reads
`db.response.returned_rows` and the span's status. MySQL and MariaDB strings (`"…"`, `\'`) are recognised only when `db.system.name`
(or `db.system`) says so. Texts of Redis, Memcached, MongoDB, CouchDB, Elasticsearch, OpenSearch, DynamoDB and Neo4j aren't
SQL and stay in the span as sent.

### Model calls
The AI page and `houston llm` read the OpenTelemetry `gen_ai.*` attributes of the spans you send: `gen_ai.operation.name`,
`gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`,
`gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens` and
`gen_ai.response.finish_reasons`. Without the provider a call is priced only when its model id is the maker's own. Input
tokens can include the cached ones or not ([how houston tells](cli.md#model-calls)). Keep a span's attributes under 2,000 bytes: prompts and replies in
them make the span unreadable for queries.

### Deploys

`houston deploy` records a deploy as a `deployment.finished` event on the service that was deployed, with an ingest
key and no sign-in:

```sh
HOUSTON_URL=https://<your-origin> HOUSTON_INGEST_KEY=hs_… houston deploy --service shop-api --env production --service-version v1.4.0
```

In GitHub Actions, put the action straight after the step that deploys:

```yaml
- id: deploy
  run: npm run deploy                # the repo's own deploy step, given an id
- uses: rocketflare-dev/houston/actions/deploy@cli-v0.9.0
  if: always() && steps.deploy.outcome != 'skipped'   # records a failed deploy, but not a job that never got to it
  with:
    url: https://<your-origin>
    key: ${{ secrets.HOUSTON_INGEST_KEY }}
    service: shop-api                # the service.name its telemetry has
    environment: production
    status: ${{ steps.deploy.outcome }}
```

| Input | |
| --- | --- |
| `url`, `key`, `service` | required |
| `environment` | `deployment.environment.name` |
| `version` | `service.version`; the commit by default. Send what the service itself reports, so the two line up |
| `status` | the deploy step's `outcome` or `job.status` (cancelled sends nothing), or `succeeded`, `failed`, `started` (a `deployment.started`) |
| `attributes` | more attributes, one `key=value` per line |
| `fail-on-error` | `true` fails the step when the event can't be sent; by default that is only a warning |

It runs the CLI with `npx`, so the runner needs Node 22 or later (`actions/setup-node`). The event carries the
repository, ref, commit, workflow and run link, and not who ran it.

A repo that deploys several services needs one step per service. An admin creates the key and stores it as the
repository's secret in one go, without seeing it: `houston keys create shop-deploys --project shop --github`
([details](cli.md#the-key-straight-into-github)). The agent skill (`houston skill install`) knows these steps, so you
can ask a coding agent to "record this repo's deploys in houston".

## Errors

houston groups errors into issues as they arrive, on the Issues page and in the CLI: `houston issues list` shows them, `houston issues get <id>` one of
them ([cli.md](cli.md#issues)). What makes an issue:

- **An exception.** On an ERROR span, an `exception` span event (`span.recordException(err)`, with the span's status set
  to error). On an ERROR or FATAL log, the attributes `exception.type`, `exception.message` and `exception.stacktrace`.
  Exceptions of one type whose stack goes through the same functions of your code are one issue, whatever the message
  says. Without a usable stack (minified code included) they are grouped by type and message.
- **Any other ERROR or FATAL log**, grouped by its message with ids, numbers, quoted values, URLs and addresses left out.
  It is dropped when its trace has an exception in the same request, since both report one failure.

Issues are kept apart by `service.name` and `deployment.environment.name`. Send `service.version` too: a resolved issue
reopens when it is seen in a version it wasn't seen in before, and stays resolved for the versions already known to have
it. Errors sent without a version reopen it every time.

Counts are estimates: errors are gathered for about 10 seconds before they are written, what is in memory when a Worker
isolate stops is lost, and a request an exporter retries can count twice. A very noisy project loses some
([limits](self-host.md#issues-in-d1)). The logs and spans themselves are all stored, so count those when it matters.
Errors more than 30 days old, or stored before houston had issues, don't make one.

**What is copied.** The latest message (1,000 characters) and stack trace (8,192) of each issue are kept in D1 as they were
sent, next to the telemetry in R2. Don't put secrets or personal data in exception messages.

### Alerts on issues
Alerts are off until a project has a channel: open "Alerts" on the Issues page, or run
`houston issues alerts --channel <id>`. Any signed-in user can; the channels themselves are added by an admin, under Settings > Channels.

- **Sent for** a new exception, and for a resolved issue that comes back in a new version or without one. New error logs without an
  exception only if you include them. Set an environment to hear about that one alone.
- **Not sent for** repeats of an open issue, ignored issues, a resolved issue still occurring in a version known to have
  it, or anything recorded while alerts were off. For how often something fails, use a monitor.
- Each channel gets at most one message a minute per project: the first 10 issues, then how many more there are. It has the
  issue's title (its message with ids and values left out), service, environment, version, the function it came from
  and links, never the message as sent or the stack trace. A message that can't be delivered is not sent again.

**How long they are kept.** Hourly counts for 30 days; an issue until it hasn't been seen for 90 days, whatever its
status. One that comes back after that is a new issue, even if it was ignored. A version not seen for 90 days is
forgotten too, except by a resolved issue.

## Cloudflare Workers

### The Workers client (recommended)

[`@rocketflare/houston-otel`](../otel/README.md) is a small client with no dependencies. With it, a Worker sends its
logs, request spans, SQL spans and AI spans to houston, all correlated in one trace per request, and metrics made
from them: `http.server.request.duration`, `db.client.operation.duration`, `gen_ai.client.operation.duration`,
`gen_ai.client.token.usage` and `houston.gen_ai.cost` (USD at list prices, cached tokens included, for models it knows or you price). It covers Hono, pino,
Drizzle on Neon, postgres.js or node-postgres, outbound `fetch`, cron, queues and Workflows. It needs `nodejs_compat`.

```sh
npm i @rocketflare/houston-otel
wrangler secret put HOUSTON_API_KEY        # an ingest key from Settings > Projects
```

```ts
import { createHouston, houstonOptionsFromEnv } from '@rocketflare/houston-otel'
import { houstonMiddleware } from '@rocketflare/houston-otel/hono'

let houston: ReturnType<typeof createHouston> | undefined
app.use('*', houstonMiddleware((c) => (houston ??= createHouston(houstonOptionsFromEnv(c.env, { serviceName: 'shop-api' })))))
```

Set `HOUSTON_OTLP_ENDPOINT` to `https://<your-origin>` as a var. Without a key the client is off and makes no fetches.
Spans carry the semconv names houston promotes (`http.route`, `http.response.status_code`, `service.name`,
`deployment.environment.name`), so filters and monitors on them stay cheap. SQL parameter values, prompts and
completions are never sent. Metrics are delta histograms and sums, sent at most every 10 s per isolate with the same
flush (`HOUSTON_METRICS=false` turns them off); the Houston overview dashboard charts them. The
[README](../otel/README.md) covers SQL, AI, metrics, Workflows and configuration.

The same client runs in a long-lived Node process (Node 22+, Hono on `@hono/node-server`): pass `background: true`
so exports never delay a response, send pino's Node build to houston with `pinoStream`, and call
`houston.shutdown()` on SIGTERM. The README's [Node](../otel/README.md#node) section has the setup.

The two options below need no code, or only a few lines.

### Workers Observability export (no code)

Workers Observability can export a Worker's traces and logs to any OTLP endpoint. Cloudflare's docs
([destinations](https://developers.cloudflare.com/workers/observability/exporting-opentelemetry-data/),
[Worker setup](https://developers.cloudflare.com/workers/observability/opentelemetry-export/)) say:

- A custom destination must accept OTLP/HTTP with **JSON** encoding (no protobuf). houston does.
- Traces and logs are separate destinations, each with its own endpoint URL and custom headers.
- Metrics can't be exported this way.
- Cloudflare sends a test export when you save a destination.

1. In the dashboard, open Observability > Destinations and add two:
   - type Traces, endpoint `https://<your-origin>/v1/traces`, header `Authorization: Bearer <key>`
   - type Logs, endpoint `https://<your-origin>/v1/logs`, the same header
2. Point the Worker at them in its `wrangler.jsonc` and deploy:
   ```jsonc
   "observability": {
     "traces": { "enabled": true, "destinations": ["houston-traces"], "head_sampling_rate": 1, "persist": false },
     "logs": { "enabled": true, "destinations": ["houston-logs"], "head_sampling_rate": 1, "persist": false }
   }
   ```
   `persist: false` sends the data to houston only. With the default (`true`) Cloudflare also keeps a copy, which counts
   toward its own Observability usage. Lower `head_sampling_rate` for busy Workers.

The docs don't say which plans include destinations. Check yours before you rely on it.

### A small exporter (any plan)

Without destinations or the client, a Worker can post OTLP/JSON itself. Send after the response with `ctx.waitUntil` so the
request never waits on it, and never let an export failure reach the user:

```ts
type Attr = { key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } }
const attr = (key: string, v: string | number | boolean): Attr => ({
  key,
  value: typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
})

/** One log record to houston. Severity numbers: 9 INFO, 13 WARN, 17 ERROR. */
export function sendLog(env: { HOUSTON_URL: string; HOUSTON_KEY: string }, ctx: ExecutionContext, service: string, severity: number, body: string, attrs: Record<string, string | number | boolean> = {}) {
  const payload = {
    resourceLogs: [{
      resource: { attributes: [attr('service.name', service)] },
      scopeLogs: [{
        scope: { name: service },
        logRecords: [{
          timeUnixNano: String(Date.now() * 1_000_000),
          severityNumber: severity,
          severityText: severity >= 17 ? 'ERROR' : severity >= 13 ? 'WARN' : 'INFO',
          body: { stringValue: body },
          attributes: Object.entries(attrs).map(([k, v]) => attr(k, v)),
        }],
      }],
    }],
  }
  ctx.waitUntil(
    fetch(`${env.HOUSTON_URL}/v1/logs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.HOUSTON_KEY}` },
      body: JSON.stringify(payload),
    }).catch(() => {}),
  )
}
```

Put the key in a secret (`wrangler secret put HOUSTON_KEY`). For many records per request, collect them and send one
batch at the end. Spans follow the same shape under `resourceSpans` / `scopeSpans` / `spans` (ids as hex strings).

## First monitors

Monitors live under Monitors > New monitor, or start from a query with "Create monitor" in the Explorer. Some to begin
with (tune the thresholds to your traffic; an event works like any log, filtered by `event_name`):

| Monitor | Signal | Query | Condition |
| --- | --- | --- | --- |
| 5xx responses | Spans | filter `kind = SERVER` and `http_status >= 500`, show count, per `service` | count > 10 over 5m |
| Server error rate | Spans | filter `kind = SERVER`, show error rate, per `service` | error rate > 2% over 5m |
| Error-log rate | Logs | show error rate (ERROR and above), per `service` | error rate > 1% over 5m |
| p95 latency | Spans | filter `kind = SERVER`, show p95 of `duration_ns`, per `http_route` | p95 > 1000 ms over 15m |

"Per" makes each service or route alert on its own. Add a channel (an email list, a Slack webhook or an app in Echo) under
Settings > Channels (`/settings/channels`, admins) first, then pick it on the monitor.

## Releasing the Workers client

The client (`otel/`, `@rocketflare/houston-otel`) is published to npm by GitHub Actions
(`.github/workflows/publish-otel.yml`), never from a laptop: don't run `npm publish` locally.

1. Bump the version with `npm version patch --workspace otel` (or `minor`) from the repo root. Set `SDK_VERSION` in
   `otel/src/houston.ts` to match: a test checks it.
2. Commit the bump.
3. Tag and push: `git tag -a otel-v0.1.0 -m "otel 0.1.0" && git push origin otel-v0.1.0`. The tag is `otel-v` + the
   new version.

The workflow runs on `otel-v*` tags, or by hand with `workflow_dispatch`, in the GitHub environment `npm`. It stops if
the tag doesn't match `otel/package.json`'s version. Then it runs `npm ci`, `npm test` and `npx tsc -b`, and publishes
with `npm publish --access public`. It uses npm trusted publishing (OIDC): no npm token is stored, and npm adds
provenance itself.

**Versioning.** Semver. Removing or renaming an export, an option or an attribute name is a breaking change.

**One-time setup.** On npmjs.com, set the package's trusted publisher to GitHub Actions with organisation
`rocketflare-dev`, repository `houston`, workflow `publish-otel.yml` and environment `npm`.
