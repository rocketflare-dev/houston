---
paths:
  - cli/**
  - shared/query/cli-filters.ts
  - shared/query/cli-query.ts
  - scripts/cli-parity.ts
  - skills/**
  - docs/cli.md
---

# CLI Patterns (`cli/`, bin `houston`)

Layout, config and login are in `cli/CLAUDE.md`. These are the rules for adding or changing a command.

## Route, command, tool
Every API route ships with its CLI command and its MCP tool in the same change, and a new tool with its command.

| You add or change | In the same change |
|---|---|
| a route | its entry in `routes.ts`, the command, the tool |
| a command | its tool, named in `tools.ts` `COMMAND_TOOLS`, or the reason in `NO_TOOL` |
| a flag or argument | the tool's argument of that name in snake_case, or the reason in `CLI_ONLY_OPTIONS` |
| a tool or one of its arguments | the command or flag behind it |
| a name | both, and the maps; a rename breaks scripts and connected apps |

How to write the tool, and when a reason is good enough: `.claude/rules/mcp.md`.

## Parity (the manifests)
- `cli/src/routes.ts` `ROUTE_COMMANDS` maps every `METHOD /path`, exactly as Hono registers it (`GET /api/monitors/:id`,
  `POST /v1/:signal{logs|traces|metrics}`), to the full command name (`monitors get`). Several routes may share one.
  `NO_COMMAND` holds browser-only routes with the reason.
- `cli/src/parity.ts` (pure) compares `app.routes` + `ingest.routes` with the commander tree (`commandNames`):
  a route with no entry, an entry for a route that's gone, a route in both lists, or a command that doesn't exist is a
  gap. Hono lists `use()` middleware as method `ALL`, so those are skipped: never register a real route with `.all()`.
- `toolGaps` there compares the command tree with the tools in `worker/lib/mcp/tools/`, names and arguments both ways.
- Checked by `cli/src/parity.test.ts` (in `npm test`) and by `scripts/cli-parity.ts`, which bundles the same check with
  esbuild (~0.3 s). The `.claude/settings.json` PostToolUse hook runs it with `--hook` after any Edit/Write under
  `worker/` or `cli/src/`: silent when clean, exit 2 with the gaps on stderr otherwise; a file that doesn't parse yet is
  reported and let through. `npm run cli:parity` runs it by hand (exit 1 on gaps).

## Commands
- One `register<Area>(program)` per file in `cli/src/commands/`, wired in `cli/src/program.ts` (`buildProgram()` has no
  side effects so the parity check can walk it). Actions get a `Ctx` (`cli/src/context.ts`): `api()` (signed in) or
  `anon()`, `project()`, `projects(all)`, `print(raw, human)`, `note(msg)`, `save(update)`.
- Data goes to stdout through `ctx.print`: under `--json` the API's JSON as it came (NDJSON for `tail`), else a dense
  plain-text table (`cli/src/output.ts`; no box drawing, colour only for severity, status and state, server text made
  inert). Progress and notes go to stderr (`ctx.note`), never stdout.
- `--json` output is a contract for scripts and agents: add fields, never rename or drop one.
- Errors: throw `CliError(message, { exitCode, hint })` (`cli/src/errors.ts`); never `process.exit` in a command. Exit
  codes `EXIT`: 0 ok, 1 error, 2 not signed in, 3 not found, 4 invalid input (400/422), 5 server unavailable. Under
  `--json` errors are JSON on stderr.
- Building a request from arguments, or picking a list from the answer, goes in `shared/` (`cli/CLAUDE.md` says where), where the
  MCP tool uses it too, and throws `CliSyntaxError`; the command wraps it in `toInvalid`.
- Never print a token in full: `redact()` (first 12 chars).
- Project routes take `ctx.project()` (`--project`, `HOUSTON_PROJECT` or the profile's). A list whose route takes
  `?project=*` has `--all-projects` and uses `ctx.projects(o.allProjects)`, with a PROJECT column when it is given. Cube commands and
  `notebook ask` send `X-Houston-Project` only for an explicit `--project`, so they cover every project by default;
  dashboard and notebook writes put the scope in the body (`--project` / `--cross`).
- Query commands share `queryOptions` (`--since`/`--from`/`--to`, `--search`, `--signal`, `--limit`, `--url` prints the
  app link instead of running).

## Filter syntax (`shared/query/cli-filters.ts`)
`field=v` eq, `field=a,b` in, `field="a,b"` eq quoted, `!=` neq / not_in, `> >= < <=`, `~` contains, `^` starts_with,
`?` exists, `!?` absent; `attr.<key>` / `res.<key>`; `duration_ns>250ms` takes units. It lives in `shared/` so the CLI,
its tests and the docs agree with the app's field rules (`parseField`, promoted aliases). Change it there, with tests,
and update the help text in `program.ts`, `docs/cli.md` and `skills/houston/SKILL.md`.

## Docs
A new command or flag updates `docs/cli.md` and, if an agent would use it, `skills/houston/SKILL.md` (bundled into the
CLI and written out by `houston skill install`). `docs/mcp.md` when a tool comes or goes.
