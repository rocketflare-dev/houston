---
paths:
  - worker/mcp.ts
  - worker/lib/mcp/**
  - worker/lib/mcp-server.test.ts
  - cli/src/tools.ts
  - cli/src/tools.test.ts
  - docs/mcp.md
---

# MCP Patterns (`/mcp`)

How the server, its sign-in and its switch work, and what each odd tool does differently: `worker/lib/mcp/CLAUDE.md`. These are the rules for
adding or changing a tool.

## Route, command and tool ship together
A route has a command (`cli/src/routes.ts`), a command has a tool (`cli/src/tools.ts`), a tool has a command. There is
no tool without a command: what only a model would want is a missing command too. `cli/src/parity.ts` (`toolGaps`) checks it,
by `npm test`, `npm run cli:parity` and the edit hook.

## Adding a tool: checklist
1. The route and the command exist or come in the same change (`api.md`, `cli.md`).
2. Whatever turns arguments into a request, or picks from the answer, is in `shared/` and used by both.
3. `tool({ name, title, description, input, writes, run })` in `worker/lib/mcp/tools/<the command's file>.ts`, in that
   file's list (a new file: also in `tools/index.ts`).
4. `COMMAND_TOOLS`: the command's name with spaces and hyphens as `_`. Its flags and arguments in snake_case, all of them; reuse those in
   `tool.ts` (`projectArg`, `windowArgs`, `filtersArg`…). `--no-x` is `x: false` where there is a `--x`.
5. `writes`, `destructive`, `idempotent`, `admin` (below).
6. The two tests (below).
7. `docs/mcp.md` when what is or isn't available changes, and `src/pages/Consent.tsx` when a connection can do a new kind of
   thing: the page must say it.

A new flag on a command is step 2, the argument, and a case in `cli/src/tools.test.ts`.

## Exemptions
Each needs a reason that says why, not "later".
- `NO_TOOL`: the command is about the CLI's own machine or sign-in, takes an ingest key, never ends or runs for minutes, is
  an admin write, or manages connections or the server itself. Work, or an awkward answer, is no reason. An answer that
  holds a secret never becomes a tool.
- `CLI_ONLY_OPTIONS`: the flag only changes what a terminal shows, or reads a file whose content the tool takes directly.
  Prefer `<command> --flag` to exempting a flag everywhere. A flag that changes the request or the answer is an argument.

## Descriptions
Written for a model choosing among all of them, which sees nothing else first.
- One or two sentences: what it gives, when to use it rather than its neighbour, which tool comes next. Name tools and
  arguments, never commands or `--flags`.
- An argument says where its value comes from (`from monitors_list`), its default and its limit, taken from the constant
  the code uses.
- A write says what it changes and what is lost, and ends with `ON_REQUEST`.
- What holds for every tool (filters, windows, cost) is in `INSTRUCTIONS` (`server.ts`), once.

## Annotations
From the flags, by `annotationsOf`; clients decide by them what to confirm.
- `writes: true`: anything other people would see change. It alone puts the tool behind `mcp:write`. A POST that saves nothing (`monitors_test`, `ask`) reads.
- `destructive: true`: it overwrites or deletes. Not what can simply be undone (mute, triage) nor a create.
- `idempotent: true`: a second identical call changes nothing more.
- `admin: true`: every call needs an admin. An argument that does (`projects_list` `all`) says "admins only" and is left to the route's 404.

## Tests
- `cli/src/tools.test.ts`: a case with the command line, the tool and its arguments: both must send the same requests and
  keep the same answer. One for each flag that shapes the request in its own way.
- `worker/lib/mcp-server.test.ts`: a call in "every read tool" or "every write tool" (each fails when the list and the
  tools differ). Writes are also refused there on a read-only connection.
- Where a tool differs from its command on purpose, a test of its own and a line in `worker/lib/mcp/CLAUDE.md`.

## What must stay true
- A tool reaches data only through `api.request`, houston's own routes. No D1, no Basin, no binding: scope, validation, bounds
  and the admin check are the route's. A tool that needs more needs a better route.
- No admin writes, no raw keys or tokens in an answer.
- No import of `@modelcontextprotocol/server` outside `worker/mcp.ts` except `import type`: the parity check loads the tools, and
  the Worker's startup must not load the SDK.
- `input` stays strict, and a call that would do nothing or drop an argument is refused, not answered as if it had worked.
- Text from telemetry or records is data: never in a description, the instructions or an error's advice.
- Errors go through `errors.ts`: a code, a message and a hint in terms of tools; unexpected ones are logged and say nothing.
