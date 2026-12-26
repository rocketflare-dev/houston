# otel/

`@rocketflare/houston-otel`: the client for sending to houston from Workers and Node (22+). It's an npm workspace
with no runtime dependencies. `hono` and `pino` are optional peers, each imported only by its own entry point (`/pino`
imports neither pino build). It speaks OTLP/HTTP JSON by hand over `fetch`, and the active span rides
`AsyncLocalStorage` (`nodejs_compat` on Workers). User docs are in
`README.md`, which is also the npm page.

## Files
- `src/index.ts`: the `.` entry. `houston.ts` has `createHouston`, `houstonOptionsFromEnv`, `disabledHouston`, the
  logger and spans, the batch per invocation and the backlog, the pending exports (`background`, `shutdown`), the
  runtime resource (Workers or Node) and the metrics export. `metrics.ts` is the delta
  aggregator fed by every finished span (instruments, semconv attributes, buckets, the cardinality cap), `pricing.ts`
  the gen_ai price table, model id matching, and the cached-token and cost rules (pure: the Worker imports it for
  `/api/llm/usage`, `worker/lib/prices/`). `otlp.ts` is the encoders, `ids.ts` the ids and
  `traceparent`, and `attributes.ts` handles flattening, `exception.*` and `withoutBoundValues`.
  `invocations.ts` has `withRequest`, `withScheduled`, `withQueue`, `withStep` and `tracedStep`. `http.ts` is the
  SERVER span shared by `withRequest` and `/hono`.
- `src/hono.ts` (`./hono`), `src/pino.ts` (`./pino`: `pinoTransmit` for the browser build, `pinoStream` for the
  Node build), `src/sql.ts` + `src/sql-text.ts` (`./sql`), `src/genai.ts` (`./genai`), `src/fetch.ts` (`./fetch`:
  `tracedFetch`, `instrumentFetch`).
- `test/*.test.ts` run in the root `npm test`. `test/node.test.ts` covers `background` and `shutdown`, with Hono on a
  real `@hono/node-server` (a dev dependency); `test/pino.test.ts` runs both pino builds; `test/fetch.test.ts` the
  outbound spans. `test/contract.test.ts` posts what the package sends to houston's real
  ingest (`worker/lib/test-app.ts`) and checks the promoted columns and the `metrics_v1` rows. It's excluded from `otel/tsconfig.json` because it
  imports the Worker.
- `scripts/otel-dogfood.ts` (root) sends the whole thing to a running dev server (`npm run otel:dogfood`).

## Invariants
- **Events are log records with a name** (`houston.event`): no body unless given a message, and never held to
  `minSeverity`. `span.addEvent` / `recordException` still make span events.
- **Never throws into the caller.** Export failures go to `onExportError`. Adapters and helpers swallow their own
  faults, and the wrapped call's result or error is what the caller sees.
- **Off is free.** No endpoint or key, or `enabled: false` / `HOUSTON_ENABLED=false`, gives `disabledHouston`: no
  fetch, and adapters return the client untouched (`tracedFetch` the fetch given, `instrumentFetch` patches nothing,
  `shutdown` resolves at once).
- **Never waits on houston, when asked.** `background: true` hands a waitUntil-less `run`'s flush to the `pending`
  set and settles at once; every export (also `flush`, `exportSpans`) is tracked there so `shutdown` can await it
  (with an unref'd timeout). Past `maxPendingFlushes` (16) a run's records go to the backlog (capped at
  `maxQueueSize`) rather than a new POST, so memory stays bounded when the endpoint is down. A `waitUntil` still
  wins. Not auto-detected: Node users pass it; `houstonOptionsFromEnv` passes it through from `defaults`.
- **Own exports are never traced.** The default export fetch is `untracedFetch(globalThis.fetch)`, resolved per
  call: a function `./fetch` made carries the fetch it wraps under `UNTRACED_FETCH`, so a patched global never
  traces houston's POSTs (a test checks it with an export made under an active span).
- **No values leave.** SQL params are never read. Inlined literals are redacted (`redactSql`) and the text is capped
  at 32,768 characters (houston keeps the text apart from the span, `shared/otlp/CLAUDE.md`). A database error's message is redacted (`redactErrorMessage`) and has no stack. An ORM's
  `params:` line is cut from every exception message, stack and status (`withoutBoundValues`). `/genai` drops
  content-looking keys (`isContentAttribute`) and never forwards a foreign span's events. `/fetch` never reads
  headers or bodies, drops a URL's userinfo, query and fragment, redacts id-looking path segments (`redactUrlPath`),
  and sends `traceparent` only to `propagateTo` hosts (default none). `pinoStream` turns `err` into `exception.*`
  only (an error's other properties, an ORM's `params`, are dropped) and cuts the `params:` line from the body too. Each rule has a test with a
  secret-looking value that must not appear in the payload.
- **Metrics come from spans.** `createMetrics().recordSpan` runs on every span `end()` (never on `exportSpans`): a
  SERVER span with `http.request.method` → `http.server.request.duration`; a CLIENT span with `gen_ai.operation.name`
  → `gen_ai.client.operation.duration`, `gen_ai.client.token.usage` and `houston.gen_ai.cost` (only for a priced
  model; cached tokens without a cache price are left out, never billed at another one); a CLIENT span with `db.system.name` → `db.client.operation.duration`; any other CLIENT span with
  `http.request.method` (`./fetch`) → `http.client.request.duration` (method, `server.address`, `server.port`,
  status, `error.type`; never the path). Attributes are picked by name from a
  fixed list per metric (`http.route` only as given, never `url.path`), so no text or value a span carries can reach
  a metric. ≤ 200 attribute sets per metric per period, then `otel.metric.overflow`. `metrics: false` makes no
  aggregator at all.
- **Metrics flush with an invocation.** `drain` adds the metrics when due: the first flush in an isolate, then once
  `metricsIntervalMs` (10 s) has passed since the last export; `flush()` and `shutdown()` force it. They ride the
  same `waitUntil` (or background) promise as the logs and spans. Delta: each export covers [last export, now] and resets.
- **The promoted names** (`shared/otlp/semconv.ts`) are `service.name`, `service.version` and
  `deployment.environment.name` on the resource, and `http.request.method`, `http.route` and
  `http.response.status_code` on request spans. The contract test holds them.
- **SQL at the driver.** Each adapter wraps the driver's own query function, duck-typed with no driver import.
  - postgres.js and neon queries are lazy thenables: patch the one object's `then`, `catch` and `finally`, so the span
    starts when the query runs and a query handed to neon's `transaction([...])` is never run by the tracing.
  - pg pools: only the promise form is wrapped, because pg-pool uses the callback form on its own client.
  - Transactions are one span. That's `BEGIN`…`COMMIT` on a pg client, postgres.js `begin`, neon `transaction`, or
    `instrumentTransactions`; a driver's span joins an already open one rather than nesting.
  - No active span, no SQL span.
- `SDK_VERSION` in `houston.ts` equals `package.json`'s version (a test checks it).

## Build
`npm run build --workspace otel` (part of the root `npm run build`) runs `build.mjs`. That's `tsc -p
tsconfig.build.json` to `dist/`, one ESM module and one `.d.ts` per source file, with the declarations' `.ts`
specifiers rewritten to `.js`. Source imports end in `.ts`. `otel/tsconfig.json` (no emit) is in the root
`npx tsc -b`.

## Release
- Bump with `npm version patch|minor --workspace otel` from the root, which also updates `package-lock.json`. Keep
  `SDK_VERSION` in step, then commit.
- Push an annotated tag `otel-v<version>`:
  `git tag -a otel-v0.1.0 -m "otel 0.1.0" && git push origin otel-v0.1.0`.
  `.github/workflows/publish-otel.yml` publishes. **Never run `npm publish` locally.**
- The workflow runs in GitHub environment `npm` and can also be run by hand (`workflow_dispatch`).
  - It fails unless the tag equals `otel-v` + `otel/package.json`'s version.
  - It then runs `npm ci`, `npm test`, `npx tsc -b` and `npm publish --access public` (whose `prepublishOnly`
    builds).
  - Publishing uses trusted publishing: OIDC, no token, and npm adds provenance.
- Versioning is semver. Removing or renaming an export, an option or an attribute name is a breaking change.
- One-time setup: on npmjs.com, add a trusted publisher for `@rocketflare/houston-otel`. It's GitHub Actions with
  org `rocketflare-dev`, repo `houston`, workflow `publish-otel.yml` and environment `npm`
  (`docs/sending-data.md` → Releasing the Workers client).
