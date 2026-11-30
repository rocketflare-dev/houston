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

## Cloudflare Workers

### The Workers client (recommended)

[`@rocketflare/houston-otel`](../otel/README.md) is a small client with no dependencies. With it, a Worker sends its
logs, request spans, SQL spans and AI spans to houston, all correlated in one trace per request, and metrics made
from them: `http.server.request.duration`, `db.client.operation.duration`, `gen_ai.client.operation.duration`,
`gen_ai.client.token.usage` and `houston.gen_ai.cost` (USD at list prices, for models it knows or you price). It covers Hono, pino,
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
with (tune the thresholds to your traffic):

| Monitor | Signal | Query | Condition |
| --- | --- | --- | --- |
| 5xx responses | Spans | filter `kind = SERVER` and `http_status >= 500`, show count, per `service` | count > 10 over 5m |
| Server error rate | Spans | filter `kind = SERVER`, show error rate, per `service` | error rate > 2% over 5m |
| Error-log rate | Logs | show error rate (ERROR and above), per `service` | error rate > 1% over 5m |
| p95 latency | Spans | filter `kind = SERVER`, show p95 of `duration_ns`, per `http_route` | p95 > 1000 ms over 15m |

"Per" makes each service or route alert on its own. Add a channel (an email list or a Slack webhook) under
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
