# houston

Logs, traces and metrics for apps on Cloudflare Workers, running on Workers itself. Send OpenTelemetry (OTLP)
from your services; houston stores it as Iceberg tables on R2 (via Basin) and lets you search, tail and alert on it.

One Worker serves everything: a Hono API under `/api` and a React single-page app. Sign-in is by emailed
link, invite only.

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
- **Team:** sign-in by emailed link, invite only, admins and members, projects shared by everyone.

Metrics are stored but not yet charted.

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

## Command line and agents

`houston` is a CLI for everything the app does: search, tail, traces, monitors and admin. It is built for scripts and
coding agents too (`--json` everywhere, stable exit codes).

```sh
npm i -g @rocketflare/houston
houston login --url https://<your houston>     # shows a code; confirm it in the browser
houston projects use <slug>
houston logs 'severity=ERROR' --since 15m
houston tail service=api
```

An agent skill teaches coding agents to use it: `houston skill install` writes it to `~/.claude/skills/houston/`.
See [docs/cli.md](docs/cli.md).

## More

- Running your own: [docs/self-host.md](docs/self-host.md)
- Sending data from your apps, and first monitors: [docs/sending-data.md](docs/sending-data.md)
- The CLI and the agent skill: [docs/cli.md](docs/cli.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)

## Licence

MIT, see [LICENSE](LICENSE).
