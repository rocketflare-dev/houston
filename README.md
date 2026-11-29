<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="public/logo-light.svg">
    <img src="public/logo.svg" width="120" alt="houston logo: a tracking dish sending a signal">
  </picture>
</p>

# houston

Logs, traces and metrics for apps on Cloudflare Workers, running on Workers itself. Send OpenTelemetry (OTLP)
from your services; houston stores it as Iceberg tables on R2 (via Basin) and lets you search, tail and alert on it.

One Worker serves everything: OTLP ingest under `/v1`, a Hono API under `/api` and a React single-page app.
Sign-in is by emailed link or Google, invite only.

**Status:** early, but usable end to end. Not yet run in production for long.

## What it does

- **Ingest:** OTLP/HTTP logs, traces and metrics (protobuf or JSON, gzip) at `/v1/*`, one API key per project.
- **Explorer:** search and filter logs and spans, a histogram you can drag to zoom, aggregates (count, percentiles,
  error rate) grouped by any field, a detail drawer, and saved queries.
- **Questions:** describe what you want to see in plain words and get an editable query back (Workers AI).
- **Traces:** recent traces, a waterfall per trace with each span's logs alongside.
- **Services:** spans, error rate, p50 and p95 latency and error logs per service, linked to Explorer and Traces.
- **Live tail:** logs and spans as they arrive, with the same filters as the Explorer.
- **Monitors:** thresholds on any aggregate, per group, checked every minute; alerts by email or Slack, with history
  and mute.
- **Team:** sign-in by emailed link or Google (restricted to your domains), invite only, admins and members, projects shared by everyone.

Metrics are stored but not yet charted.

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
houston monitors list
```

Filters are `field=value`, `!=`, `>`, `>=`, `<`, `<=`, `~` (contains), `^` (prefix), `?` (exists), with
`attr.<key>` and `res.<key>` for attributes; `houston --help` has the full syntax.

**Output.** `--json` prints the API's JSON (NDJSON for `tail`) for scripts and agents, with stable exit codes.
`--url` prints the link that opens the same query in the app instead of running it.

```sh
houston logs severity=ERROR --since 1h --json | jq '.rows[].body'
houston agg p95:duration_ns --signal spans --by http_route --url
```

**Agent skill.** `houston skill install` writes a skill to `~/.claude/skills/houston/` that teaches coding agents to
use the CLI.

More: [docs/cli.md](docs/cli.md).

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
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)

## Licence

MIT, see [LICENSE](LICENSE).
