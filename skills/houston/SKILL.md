---
name: houston
description: Use the houston CLI to look at production telemetry. Use when asked to search logs or traces, check errors, list or triage issues (grouped errors), find what's failing in production, look at a slow endpoint, optimise a database or find slow, repeated (N+1) or failing queries, follow a trace, tail live logs or spans, check a deploy, set up a repo or CI workflow to record its deploys in houston, send events, create or check monitors and alerts, chart metrics or compare numbers across projects, read or edit dashboards and notebooks, ask a notebook a question, or verify that instrumentation (OpenTelemetry, OTLP) actually sends data to houston.
---

# houston CLI

houston stores OpenTelemetry logs, spans and metrics and searches them. The `houston` command reads them from a
terminal. Every search reads stored data, and **the cost is the data scanned**, so keep windows narrow and filters
specific.

## Setup

```sh
npm i -g @rocketflare/houston      # or: npx @rocketflare/houston <command>
houston whoami --json              # signed in? which server and project?
```

If `whoami` exits 2 (not signed in), a human has to sign in once. Run this and give them the URL and code it prints:

```sh
houston login --url https://<their houston server>
```

They open the URL in a browser where they're signed in, type the code into the page, and press Sign in (the URL
doesn't carry the code: give them both). The token
goes into `~/.config/houston/config.json`. In CI, set `HOUSTON_URL` and `HOUSTON_TOKEN` instead.

Choose the project before searching:

```sh
houston projects list --json
houston projects use <slug>        # saved; or pass --project <slug> on any command, or set HOUSTON_PROJECT
```

## CLI or MCP tools

houston also has an MCP server, whose tools are these commands: `houston issues get` is `issues_get`, `--all-projects` is
`all_projects`, and the answer is the `--json` output. If you have those tools, use them when the CLI isn't installed or
signed in; everything below about windows, filters and what to ask first holds for them too. Use the CLI when it works and
you want to pipe or save output, and for what has no tool: `tail`, `notebook ask`, `send`, `deploy`, and admin changes.

## Rules

- Always pass `--json`. The output keeps a stable shape: the API's JSON. Errors go to stderr as JSON, with a non-zero
  exit code: 2 not signed in, 3 not found, 4 invalid input, 5 server unavailable.
- Always pass a window, and start small: `--since 15m`, then widen to `1h` or `6h` only if you need to. Searches are
  capped at 30 days. Never search days of data to find one thing.
- Narrow with filters (`service=`, `severity=`, `http_status>=`) and keep `--limit` low (20 to 50). Use
  `--fields ts,service,body` to cut rows down to what you need.
- Prefer aggregates (`count --by`, `agg`) to pulling raw rows when the question is "how many" or "which".
- Search lags 1 to 2 minutes behind ingest. For the last minute, or to watch something happen, use
  `houston tail`, which is live.
- Never print, log or commit a token or an ingest key. `whoami` and `tokens list` only show prefixes. Leave them that
  way.

## Filter syntax

Filters are arguments. Quote them in the shell when they contain `>`, `<`, `?`, spaces or `!`.

| Form | Meaning |
| --- | --- |
| `field=value` | equals |
| `field=a,b` | one of (in) |
| `field!=value`, `field!=a,b` | not equal / not in (also matches when absent) |
| `'field>n'` `'field>=n'` `'field<n'` `'field<=n'` | numbers, or RFC3339 times on `ts` |
| `field~text` | contains, case-insensitive |
| `field^prefix` | starts with |
| `'field?'` / `'field!?'` | present / absent |
| `field="a, b"` | a quoted (JSON) string: commas, spaces, `"42"` as a string |

Fields are columns: `service`, `severity` (TRACE DEBUG INFO WARN ERROR FATAL), `severity_number`, `body`, `trace_id`,
`span_id`, `env`, `host`, `service_version`, `http_method`, `http_route`, `http_status`. Spans also have `name`, `kind`
(SERVER CLIENT INTERNAL PRODUCER CONSUMER), `status` (OK ERROR UNSET), `duration_ns` and `parent_span_id`. Attributes
are `attr.<key>` and resource attributes `res.<key>`. OpenTelemetry names map to their columns, so
`attr.http.route` is `http_route`. `duration_ns` takes units: `'duration_ns>250ms'`. Words that aren't filters become
the free-text search (body for logs, name for spans), or pass `--search`.

## Commands

```sh
houston logs  [filters] --since 15m --limit 50 --json
houston spans [filters] [--roots] --since 15m --json        # --roots: one row per trace
houston count [filters] --by service --since 1h --json
houston agg p95:duration_ns 'kind=SERVER' --signal spans --by http_route --since 1h --json
houston agg error_ratio --signal spans --by service --since 1h --json
houston histogram [filters] --since 1h --json               # over time, by severity or status
houston facets service --window 1h --json                   # top values of a field
houston services --window 1h --json                         # per service: spans, errors, p50/p95, logs
houston trace <trace_id> --ts <time of a row in it> --json   # a root span's ts + --dur <its ms>: a narrower search
houston trace-errors <id> <id> … --since 1h --json
houston db candidates [--kind repeated,slow] [--all-projects] --since 24h --json   # what to optimise in the database, most time at stake first (≤ 7d)
houston db queries --sort total|p95|calls|repeats [--all-projects] --json    # every statement's numbers, no SQL (also p50, max, errors, rows; --url: the page)
houston db query <id> --json                                # its SQL, numbers, callers; id from those lists or a db span's attributes["houston.db.query_hash"]
houston llm [--by model|path|service] [--all-projects [--by project]] [--sort cost|tokens|calls|p95|errors] --since 24h --json   # model calls: cost (USD), tokens, latency, errors, cut replies (≤ 7d; --url: the page)
houston tail [filters] --signal logs|spans --for 30s --count 50 --json   # live NDJSON, then exits
houston ask "slow checkout requests in the last hour" --json            # proposes a query; add --run
houston saved list|save|run|update|delete
houston overview --json                                     # every project, last 24h: monitors firing, new and regressed issues; no scan
houston monitors list|get|create|edit|delete|mute|unmute|test|events|series   # list --all-projects: every project's
houston issues list [--status open|resolved|ignored|all] [--env '*'] [--service <svc>] [--all-projects] --since 24h --json   # errors, grouped
houston issues get <id> --json                              # latest message and stack, versions, sample trace ids
houston issues resolve|reopen|ignore <id>                   # triage: only when asked to
houston issues alerts [--channel <id>|--no-channel] [--logs|--no-logs] [--env <env>|--all-envs]   # no flags: shows them; no channels = off
houston events [name] [filters…] --since 24h --json          # event names with counts, or one event's occurrences
houston send logs|events|spans|metrics …                    # one test record, with an ingest key
houston deploy --service <svc> --env <env> [--status failed]  # record a deploy (CI; ingest key from the environment)
houston cube meta --json                                    # the Logs, Spans, Metrics cubes: measures, dimensions
houston cube query '<drizzle-cube JSON>' [--project <p>] [--no-cache] --json   # every project unless --project; cached 1 min–1 h by window
houston cube sql|explain '<JSON>' --json                    # the SQL (with its bounds) / Basin's plan; runs nothing
houston dashboards list|get|create|update|delete|reset --json   # shared dashboards (drizzle-cube configs); get overview
houston notebooks list|get|create|update|delete --json     # shared notebooks
houston notebook ask "<question>" [--project <p>|--notebook <id>] --since 6h [--json]   # the notebook agent: queries and charts, streamed
```

Every search command takes `--url`, which prints the browser link for the same query so you can give it to a human.

## Recipes

**Is anything wrong, in any project?** `houston overview --json`: `attention` has the monitors firing or in error and the
new or regressed issues (`count` over the 24 h), each with its `project`; pass that `project.slug` as `--project` to look into one.

**What's failing in production right now?**
Start with the issues: errors already grouped, with `isNew` and `regressed`. They cost no scan, and default to
`production`; `filters` in the answer says what was applied. Counts are estimates.
```sh
houston issues list --since 24h --json
houston issues get <id> --json                               # then: houston trace <samples[].traceId> --ts <its ts> --json
houston services --window 1h --json
houston count 'severity=ERROR,FATAL' --by service --since 1h --json
houston logs 'severity=ERROR,FATAL' service=<worst> --since 15m --limit 20 --fields ts,body,trace_id --json
```

**A slow endpoint**
```sh
houston agg p95:duration_ns 'kind=SERVER' --signal spans --by http_route --since 1h --json
houston spans 'kind=SERVER' http_route=/api/checkout 'duration_ns>1s' --since 1h --limit 10 --json
```

**Optimise my database**
```sh
houston db candidates --since 24h --json                     # kind, evidence, next, trace, timeAtStakeNs (an upper estimate)
houston db query <candidate id> --json                       # text (the SQL), statement.callers (which routes and jobs run it)
houston trace <trace.traceId> --ts <trace.ts> --json         # it in context
```
Take them in order. Find the SQL in the code through its `callers` and table, then act by kind: `repeated` → one query for
all items instead of one each; `slow` → `EXPLAIN (ANALYZE, BUFFERS)` before proposing an index (ask before running it on
production); `connection` → pooling and idle suspend, not the SQL; `busy` → cache or call less; `rows` → limit or
paginate; `failing` → the error on the trace's span. houston sees the client's timing only: say "likely" until a plan confirms it.
With `--all-projects` it is one list over every project: each entry's `project.slug` is what `--project` takes for `db query` and `trace`.
After the fix is deployed, compare `houston db query <id>` over a window before and one after. Changed SQL gets a new id.

**What do our model calls cost, and where?**
```sh
houston llm --since 7d --json                                # models[], paths[], services[], rows[] (the finest), totals, prices
houston trace <slowest.traceId> --ts <slowest.ts> --json     # an entry's slowest call in context
houston prices <words in the model name> --json              # its list price (USD per 1M tokens), and sync.checkedAt
```
`cost` is list prices; null means no price is known, not free, and with `unpriced.tokens` > 0 it is a floor: say so. Never add up or
average the `p95Ns` of several entries. Look for a large `tokens.input` with little `cacheRead` (prompt caching), `truncated` replies
(the token limit), and an expensive model on a path that a smaller one could serve (suggest a comparison, don't assume).

**From an error log to its trace**
```sh
houston logs 'severity=ERROR' 'trace_id?' --since 15m --limit 5 --fields ts,service,body,trace_id --json
houston trace <trace_id> --ts <that row's ts> --json        # every span; status ERROR marks the failure
houston logs trace_id=<trace_id> --from <ts - 1m> --to <ts + 1m> --json
```

**Did a deploy break something?** Compare the window before with the window after (`service_version` tells versions
apart):
```sh
houston count --by service_version 'severity=ERROR,FATAL' service=<svc> --since 2h --json
houston agg error_ratio --signal spans service=<svc> --by service_version --since 2h --json
houston tail service=<svc> 'severity=ERROR,FATAL' --for 2m --json
```

**Create a monitor** (try it first with `test`, which saves nothing):
```sh
houston monitors test --signal spans 'kind=SERVER' --agg error_ratio --by service --op gt --threshold 0.02 --window 5m --json
houston channels list --json
houston monitors create --name "Server error rate" --signal spans 'kind=SERVER' --agg error_ratio --by service \
  --op gt --threshold 0.02 --window 5m --channel <channel id> --json   # checked every 5m unless --every
```

**Metrics, or a number across projects**: the cubes (`houston cube meta --json` lists the members). Filter metrics on
`name`; gauges take `valueAvg` or `valueLast`, delta sums `valueSum`, histograms `histogramAvg` (`histogramAvgMs` for
durations in seconds, e.g. `http.server.request.duration`); `tokens` and `cost` (USD) need no name filter. Always give a
`dateRange` (≤ 30 days; the default is the last 24 h):
```sh
houston cube query '{"measures":["Metrics.valueAvg"],"dimensions":["Metrics.service"],"filters":[{"member":"Metrics.name","operator":"equals","values":["process.cpu.utilization"]}],"timeDimensions":[{"dimension":"Metrics.ts","granularity":"hour","dateRange":"today"}]}' --json
houston cube query '{"measures":["Spans.p95DurationMs","Spans.errorRate"],"dimensions":["Spans.project","Spans.service"],"timeDimensions":[{"dimension":"Spans.ts","dateRange":"last 1 day"}]}' --json
```

**What changed?** Deploys are events: `houston events deployment.finished service=<svc> --since 24h --json`, then compare
errors before and after its `ts`. For product questions, `houston events --json` lists the names, then
`houston count event_name=<name> --by attr.<key>` or `houston agg count_distinct:attr.user.id event_name=<name>`.

**Set up a repo to record its deploys**
1. Find what deploys it (`.github/workflows/`, or a deploy script) and each deployed service's `service.name`: look for
   it in the repo's telemetry setup and check it against `houston services --window 24h --json`. They must match exactly,
   or the deploys won't line up with the service's own data. Ask if you can't tell.
2. The workflow needs an ingest key for the project as the secret `HOUSTON_INGEST_KEY` (`gh secret list` shows whether
   it's there). Creating a key needs a houston admin and changes shared state, so ask first. Always use `--github`: it
   makes the key and stores the secret through `gh` without showing the key to anyone:
   ```sh
   houston keys create <repo>-deploys --project <slug> --github --json   # --repo owner/name, --github-env production
   ```
3. Add the action straight after the step that deploys, one per service:
   ```yaml
   - id: deploy
     run: npm run deploy                # the repo's own deploy step, given an id
   - uses: rocketflare-dev/houston/actions/deploy@cli-v0.9.0
     if: always() && steps.deploy.outcome != 'skipped'   # records a failed deploy, but not a job that never got to it
     with:
       url: https://<their houston server>
       key: ${{ secrets.HOUSTON_INGEST_KEY }}
       service: shop-api                # the service.name its telemetry has
       environment: production
       status: ${{ steps.deploy.outcome }}
   ```
   The runner needs Node 22 or later (`actions/setup-node`). `version` defaults to the commit: when the service reports
   another `service.version`, pass that one. If houston can't be reached the step only warns.
4. Outside GitHub Actions, run this after the deploy, with `HOUSTON_URL` and `HOUSTON_INGEST_KEY` from the CI's secrets:
   `npx --yes @rocketflare/houston deploy --service <svc> --env production --service-version <version> --status succeeded`
   (`--status failed` when it failed). Don't let its failure fail the deploy.
5. After the next deploy, wait 2 minutes: `houston events deployment.finished service=<svc> --since 1h --json`.

**Verify instrumentation**: send a marker, then see it arrive live:
```sh
houston tail service=<svc> --for 60s --count 1 --json &     # live, no lag
# trigger the instrumented code path, or send a synthetic record:
HOUSTON_INGEST_KEY=<key from the environment, never echoed> houston send logs "instrumentation check" --service <svc> --json
```
If nothing arrives, check the exporter's endpoint (`<server>/v1/logs|traces|metrics`, OTLP/HTTP, not gRPC), the
`Authorization: Bearer <ingest key>` header, and `service.name`.

## Don't

- Don't run wide or unwindowed searches (`--since 30d` without filters) to find one event. Narrow first.
- Don't pull thousands of rows to count them: use `count` or `agg`.
- Don't print tokens or ingest keys, or put them in files, commits or command lines that get logged. Read them from
  the environment.
- Don't resolve or ignore issues, change issue alerts, or create or edit monitors, channels, users or keys unless asked to. Admin commands change shared state.
