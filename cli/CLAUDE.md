# cli/

The `houston` CLI: an npm workspace (bin `houston`, Node ≥ 22), commander + chalk, bundled by `build.mjs` (esbuild)
with the `shared/` code it imports (filters, AST, URL state, waterfall, format) and `skills/houston/SKILL.md` (text
loader) into one dependency-free `dist/cli.js`. Rules for commands, `--json`, exit codes and route parity:
`.claude/rules/cli.md`. User docs: `docs/cli.md`.

## Files
- `src/cli.ts` entry (NO_COLOR, EPIPE as a normal stop); `src/program.ts` `buildProgram()` (global `--json`,
  `--project`, `--profile`, help text with filter syntax and exit codes) and `commandNames()`.
- `src/context.ts` `makeCtx` → `Ctx` (`projects(all)` is `*` for `--all-projects`, on `issues list`, `monitors list`, `db candidates`, `db queries` and `llm`); the one error printer (exit code from `CliError`, JSON on stderr under `--json`,
  stack with `HOUSTON_DEBUG`).
- `src/config.ts`: `~/.config/houston/config.json` (or `$XDG_CONFIG_HOME/houston/`, or `HOUSTON_CONFIG`; dir 700, file
  600): named profiles `{ url, token, tokenId, user, project }` and `current`. `HOUSTON_URL|TOKEN|PROJECT|PROFILE`
  override. The default server is the placeholder `https://houston.example.com`. `redact()`.
- `src/api.ts` (its error wording is `shared/api-error.ts`, shared with the MCP tools): fetch with `Authorization: Bearer hsc_…` (plus any per-request `headers`); the server's `{ error,
  message?, issues? }` becomes a `CliError` with a hint and an exit code. `stream()` returns the `Response` of a
  long-lived request (SSE, 10 min) after the same error handling.
- `src/output.ts`: dense tables, `inert()` for server text, `json()`.
- `src/errors.ts`: `CliError`, `EXIT`, and `toInvalid`, which turns a `CliSyntaxError` of shared code into exit 4.
- What a command asks the API and picks from the answer is pure and lives in `shared/`, so another caller with the same
  arguments does the same: `query/cli-query.ts` (search, events, traces, saved, ask), `monitor-draft.ts` (specs, mute),
  `issues/api.ts` (list query, alerts), `db-view.ts` and `statement-sql.ts` (`db`), `llm-view.ts`, `model-prices.ts`,
  `cube-items.ts` (dashboards, notebooks). Commands keep the options, files, links, tables and notes.
- `src/commands/`: `auth.ts` (login, logout, whoami, tokens, profiles, skill), `admin.ts` (projects, keys, users,
  channels), `connections.ts` (`connections list|revoke`: your apps on the MCP server; `mcp status|enable|disable`: its switch, admin; types from `shared/mcp.ts`), `search.ts` (logs, spans, count, agg, histogram, facets, services, events, trace, trace-errors, saved, ask; row tables
  use the app's `DEFAULT_COLUMNS` from `shared/columns.ts`, response types from `shared/query/responses.ts`),
  `db.ts` (`db candidates`, `db queries`, `db query`: one `GET /api/db/queries`, rules and wording from `shared/db-insights.ts`; no SQL in the lists; with `--all-projects` every printed command names the row's `--project`; `query`
  takes the SQL from the statement's slowest span when none is stored),
  `prices.ts` (`prices`: one `GET /api/llm/prices`, searched and sorted by `shared/model-prices.ts`; no project),
  `llm.ts` (`llm`: one `GET /api/llm/usage`, the list picked by `--by`, `project` only with `--all-projects`; types from `shared/llm-usage.ts`, the window options from `db.ts`, `--url` from `shared/llm-view.ts`),
  `tail.ts` (WebSocket, NDJSON under `--json`, reconnects with backoff), `monitors.ts`, `overview.ts` (every project at a glance;
  `shared/overview.ts`), `issues.ts` (list, get, resolve,
  reopen, ignore: one PATCH; `alerts` reads the settings, lays the flags over them and PUTs them whole; types from
  `shared/issues/api.ts`), `send.ts` (one OTLP/JSON record
  with an ingest key, `--key` or `HOUSTON_INGEST_KEY`; `postEvent`), `deploy.ts` (`deployEvent`, pure: a
  `deployment.finished` / `.started` event for a service, CI attributes from GitHub's environment, never the actor;
  `actions/deploy/` is the GitHub Action around it: inputs reach `deploy.sh` as environment variables only), `admin.ts` (`keys create --github`: `src/github.ts` pipes the new key to `gh secret set` on stdin, never printing it, and
  revokes it when that fails), `cube.ts` (meta, query, sql, explain: drizzle-cube JSON inline,
  `@file` or `-`; `query --no-cache` sends `x-cache-control: no-cache`; only an explicit `--project` sends
  `X-Houston-Project`, read from `ctx.flags`, so without it a query covers every project), `dashboards.ts`
  (`dashboards` and `notebooks`: list, get, create, update, delete, plus `dashboards reset`; scope is `projectId` in
  the body from `--project` / `--cross`; `notebooks` also gets `ask`, aliased `notebook ask`), `notebook.ts` (`ask`:
  `POST /api/cube/agent/chat` through `client.stream`, the SSE parsed by `sseEvents` and shown as it arrives;
  `--notebook` sends its scope and history and PATCHes the exchange back; range flags become `X-Houston-Range`; an
  `error` event is exit 5).
- `src/routes.ts` (the route → command manifest), `src/tools.ts` (command → MCP tool, or the reason for none, and the flags only the CLI has),
  `src/parity.ts` + `parity.test.ts` (both checks). A new command or flag ships with its tool or argument, and the reverse: `worker/lib/mcp/CLAUDE.md`.

## Login
`houston login [--url]` runs the device-code flow (`worker/auth/CLAUDE.md`): it prints the `/cli` URL and the code
separately (the page never takes the code from the URL; an older server's `?code=` is stripped), opens the bare URL
unless `--no-browser`, polls, and saves the token in the current (or `--profile`) profile. Nothing listens on
the CLI's machine, so it works over SSH. `logout` revokes the token on the server (`--local` only forgets it).

## Testing
`npm test` runs `src/api.test.ts`, `src/commands/cube.test.ts`, `src/commands/notebook.test.ts`, `src/commands/search.test.ts` (default columns), `src/commands/issues.test.ts`, `src/commands/db.test.ts`, `src/commands/llm.test.ts`, `src/commands/prices.test.ts`, `src/commands/connections.test.ts`, `src/commands/overview.test.ts` (`overview` and `--all-projects`, through the command tree) and `src/parity.test.ts`, `src/tools.test.ts` (a command and its MCP tool ask the API the same thing), `src/commands/deploy.test.ts` (the event, and the action's script with `npx` stubbed); `npx tsc -b` includes
`cli/tsconfig.json` (which excludes the parity and tools tests: they import the Worker). `npm run build` then `npm run cli --
--help` to try it.

## Release
- Steps: `npm version patch|minor` in `cli/` (or `npm version … --workspace cli` from the root, which also updates
  `package-lock.json`), set `CLI_VERSION` in `actions/deploy/deploy.sh` (a test checks it) and the tag in
  `docs/sending-data.md` and `skills/houston/SKILL.md` (tested too), commit, then push a tag `cli-v<version>`: `git tag -a cli-v0.1.5 -m "cli 0.1.5" && git push origin cli-v0.1.5`.
  `.github/workflows/publish-cli.yml` publishes. **Never run `npm publish` locally.**
- The workflow (GitHub environment `npm`, also runnable by hand with `workflow_dispatch`) fails unless the tag equals
  `cli-v` + `cli/package.json`'s version, then runs `npm ci`, `npm test`, `npx tsc -b` and `npm publish --access public`
  with trusted publishing (OIDC, no token; provenance added by npm).
- Versioning is semver. Any change to `--json` output shapes or exit codes is at least a minor bump.
- Bump for any change under `cli/src/`, `cli/README.md` (the npm page) or the `shared/` code it bundles. Use annotated tags (`-a -m`).
- One-time setup: an npm trusted publisher for org `rocketflare-dev`, repo `houston`, workflow `publish-cli.yml`,
  environment `npm` (`docs/cli.md` → Releasing).
