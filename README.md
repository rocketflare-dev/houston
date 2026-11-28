# houston

Logs, traces and metrics for apps on Cloudflare Workers, running on Workers itself. Send OpenTelemetry (OTLP)
from your services; houston stores it as Iceberg tables on R2 (via Basin) and lets you search, tail and alert on it.

One Worker serves everything: a Hono API under `/api` and a React single-page app. Sign-in is by emailed
link, invite only.

**Status:** early. The scaffold (sign-in, users, projects, API keys) is in; ingest, search, live tail, monitors
and natural-language queries are being built.

## Quick start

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

Running your own: [docs/self-host.md](docs/self-host.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT, see [LICENSE](LICENSE).
