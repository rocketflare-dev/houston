<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="public/logo-light.svg">
    <img src="public/logo.svg" width="120" alt="houston logo: a tracking dish sending a signal">
  </picture>
</p>

# houston

Logs, traces and metrics for apps on Cloudflare Workers, running on Workers itself. Send OpenTelemetry (OTLP)
from your services; houston stores it as Iceberg tables on R2 (via Basin) and lets you search, chart, tail and alert
on it, and ask about it in plain words.

One Worker serves everything: OTLP ingest under `/v1`, a Hono API under `/api` and a React single-page app.
Sign-in is by emailed link or Google, invite only.

**Status:** early, but usable end to end. Not yet run in production for long.

![Houston overview, the built-in dashboard across every project: requests, error rate, p95 latency, log lines, error logs and services, then requests by project, request latency percentiles, span error rate by service and log lines by severity over the last hour](docs/images/dashboard.png)

![A trace in houston: a checkout request across five services, with spans coloured by type (HTTP in, HTTP out, database, internal), hatched self time, and the drawer open on an INSERT showing its formatted SQL](docs/images/trace.png)

## What it does

- **Ingest:** OTLP/HTTP logs, traces and metrics (protobuf or JSON, gzip) at `/v1/*`, one API key per project.
- **Home:** "Houston, do we have a problem?", answered across every project over the last 24 hours: monitors firing and
  new or regressed issues, a card per project with its requests, error rate and p95, and the latest deploys, dashboards
  and notebooks. A question typed there opens a notebook.
- **The app:** the same two-row header on every page (title, project, time range and Refresh, then the page's
  toolbar), a grouped menu (Home; Analysis; Observability; Settings), and light and dark themes.
- **Explorer** (`/explorer`): search and filter logs and spans, a histogram you can drag to zoom, aggregates (count,
  percentiles, error rate) grouped by any field, a detail drawer, and saved queries.
- **Questions:** describe what you want to see in plain words and get an editable query back (Workers AI).
- **Traces:** recent traces, a waterfall per trace with each span's logs alongside.
- **Dashboards:** charts on a semantic layer over logs, spans and metrics
  ([drizzle-cube](https://www.npmjs.com/package/drizzle-cube)), across projects or for one. Houston overview is built
  in (requests, errors, latency, logs, SQL and gen AI across every project). Mine and Others lists, Add chart and Add
  text, editable by everyone; query results are cached in KV for a minute.
- **Notebooks:** ask a question ("Houston, do we have a problem?" on Home, or `houston notebook ask`) and an agent
  queries the cubes and answers with the queries, charts and notes behind it, over one project or all of them (Workers
  AI); save one as a dashboard.
- **Database:** what to optimise in the queries of a project, or of every one in a single ranked list (repeated, slow, busy, failing, too many rows), every statement's numbers, its SQL and callers.
- **AI:** what your services' model calls cost: tokens (cached ones apart), latency, errors and cut replies by model, path or service, in one project or all of them, with the slowest and latest calls linked to their traces (`houston llm`).
- **Services:** spans, error rate, p50 and p95 latency and error logs per service, linked to Explorer and Traces.
- **Metrics:** OTLP metrics are charted on dashboards. The Workers client (`@rocketflare/houston-otel` 0.2) sends
  request, SQL and gen_ai duration, gen_ai token usage and gen_ai cost in USD by model, on by default; Houston
  overview charts them.
- **Live tail:** logs and spans as they arrive, with the same filters as the Explorer.
- **Issues:** errors grouped as they arrive, with first and last seen, counts, versions, the latest stack trace and sample
  traces, linked from the logs and spans that have them. Resolve or ignore them; a resolved one reopens when a new version
  has it again. Alerts by email, Slack or Echo on new and returning ones. Kept until unseen for 90 days, hourly counts for 30.
- **Monitors:** thresholds on any aggregate, per group, checked every minute; alerts by email, Slack or Echo, with history
  and mute.
- **Team:** sign-in by emailed link or Google (restricted to your domains), invite only, admins and members, projects shared by everyone.

## CLI

`houston` does everything the app does, from a terminal, a script or a coding agent.

**Install** (Node 22 or later):

```sh
npm i -g @rocketflare/houston
npx @rocketflare/houston whoami    # or run it without installing
```

**Sign in once.** `login` prints a URL and a code; confirm the code in a browser where you're signed in to houston.
Nothing listens on your machine, so it works over SSH and in containers.

```sh
houston login --url https://<your houston>
houston whoami                     # user, server, profile and project
houston logout
houston --profile staging login --url https://<another houston>   # profiles: one per server
houston profiles list
houston profiles use staging
```

**Choose a project** (saved in the profile), or pass `--project` to any command:

```sh
houston projects use <slug>
houston logs --project <slug>
```

**Everyday commands:**

```sh
houston logs severity=ERROR --since 1h                          # recent errors
houston agg p95:duration_ns --signal spans --by http_route --since 1h   # p95 latency by route
houston trace 4bf92f3577b34da6a3ce929d0e0e4736                  # one trace's waterfall
houston tail service=api                                        # live, as rows arrive
houston ask "slowest checkout requests in the last hour"        # plain words to a query
houston overview                                                # what needs attention, in every project
houston issues list                                             # open errors, grouped
houston monitors list
houston cube query @cpu.json                                    # metrics and rollups, every project
houston dashboards get overview                                 # Houston overview's charts
houston notebook ask "do we have a problem?" --since 6h         # an answer with its queries and charts
```

Filters are `field=value`, `!=`, `>`, `>=`, `<`, `<=`, `~` (contains), `^` (prefix), `?` (exists), with
`attr.<key>` and `res.<key>` for attributes; `houston --help` has the full syntax.

**Output.** `--json` prints the API's JSON (NDJSON for `tail`) for scripts and agents, with stable exit codes.
`--url` prints the link that opens the same query in the app instead of running it.

```sh
houston logs severity=ERROR --since 1h --json | jq '.rows[].body'
houston agg p95:duration_ns --signal spans --by http_route --url
```

**Deploys.** `houston deploy`, or the GitHub Action in `actions/deploy`, records each deploy as an event on the service it
deployed ([how](docs/sending-data.md#deploys)).

**Agent skill.** `houston skill install` writes a skill to `~/.claude/skills/houston/` that teaches coding agents to
use the CLI.

More: [docs/cli.md](docs/cli.md).

## MCP server

AI clients that can't run the CLI, such as claude.ai, Claude Desktop and ChatGPT, connect to `https://<your houston>/mcp`. Its tools are the CLI's
commands, without the admin changes; each person approves their own apps, and an admin can turn it off. How to connect one:
[docs/mcp.md](docs/mcp.md).

## What it costs

A best guess, not a quote. houston runs on your Cloudflare account, so you pay Cloudflare's usage prices on the
Workers Paid plan ($5/month). The estimate assumes a Workers app instrumented with `@rocketflare/houston-otel`: each
request sends about 5 spans and 2 logs (about 7 KB) in two OTLP posts. Data is kept for a year, at about 9×
compression in Iceberg.

| App traffic | Ingest Worker requests | Basin ingest | R2 storage after a year | D1 writes | Per month |
| --- | --- | --- | --- | --- | --- |
| 10k requests/day | 0.6M (included) | 2 GB (included) | ~0.3 GB | 0.6M (included) | ≈ $0 |
| 100k requests/day | 6M (included) | 21 GB (included) | ~28 GB, $0.40 | 6M (included) | ≈ $0.50 |
| 1M requests/day | 60M, $15 | 210 GB, $16 | ~280 GB, $4 | 60M, $10 | ≈ $45 |

On top of that:

- **Monitors** are the main cost at low volume. Each evaluation is one Basin SQL query, billed at the 10 MB minimum.
  A monitor checked every minute is about $1.10/month, and every 5 minutes about $0.22.
- **Searching** in the app or the CLI is about $0.000025 a query (at the minimum), and a page view runs two or three.
  A thousand queries a day is about $0.75/month.
- **Ask** is one Workers AI call, about $0.001 a question. A **notebook** question is several (one per turn, up to 8)
  plus the queries it runs. Dashboard cards are one query each, cached for a minute. **Live tail** costs nothing when
  nobody is watching.
- **Issues** write to D1 by the number of different errors, not of occurrences: about 5 rows per issue every 10
  seconds while it keeps happening. One error that never stops is about 1.1M rows a month (per Worker isolate that receives it),
  ten are 11M, against 50M included, then $1 per million. Limits cap a project at about 6,000 rows a minute, and
  Hourly pruning bounds the size, and
  `ISSUES=off` stops the writes ([details](docs/self-host.md#issues-in-d1)).

At high volume the costs come from the ingest requests and bytes. Trim noisy attributes, or turn SQL text off with
`HOUSTON_DB_QUERY_TEXT=false`, to send less. The figures use Cloudflare's published prices as of late 2026:
- Basin sink: $0.06/GB, plus up to $0.04/GB for transforms, after 50 GB/month included.
- R2: $0.015 per GB-month.
- Basin SQL: $2.50/TB scanned, with a 10 MB minimum per query.
- Workers: $0.30 per million requests after 10M included.
- D1: $1 per million writes after 50M included.

Check them before you rely on them. Each query's scanned bytes are recorded in `query_stats`, and ingest volumes in
`ingest_stats`.

## Run it locally

Needs Node 24+.

```sh
npm install
cp .dev.vars.example .dev.vars   # set ADMIN_EMAIL to your address
npm run db:migrate:local
npm run dev                      # http://localhost:5299
```

Open the app, enter your `ADMIN_EMAIL` and the sign-in link appears in the dev server's console (no email is
sent in dev without `RESEND_API_KEY`). As admin you can invite users, create projects and make API keys.

```sh
npm test        # vitest
npx tsc -b      # typecheck
npm run build
```

For data, see "Real data in local dev" in [docs/self-host.md](docs/self-host.md): it points dev ingest at streams in a
bucket of your own and seeds them (`scripts/seed.ts`).

## More

- Running your own: [docs/self-host.md](docs/self-host.md)
- Sending data from your apps, and first monitors: [docs/sending-data.md](docs/sending-data.md)
- The Workers client (`@rocketflare/houston-otel`: logs, request, SQL and AI spans): [otel/README.md](otel/README.md)
- The CLI and the agent skill: [docs/cli.md](docs/cli.md)
- Connecting AI clients over MCP: [docs/mcp.md](docs/mcp.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)

## Licence

MIT, see [LICENSE](LICENSE).
