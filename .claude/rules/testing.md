---
paths:
  - "**/*.test.ts"
  - vitest.config.ts
  - worker/lib/test-*.ts
  - shared/query/match.fixtures.ts
  - shared/otlp/fixtures/**
---

# Testing Patterns

## What runs
`npm test` is `vitest run` over `shared/**/*.test.ts`, `worker/lib/**/*.test.ts`, `cli/src/**/*.test.ts` and
`otel/test/**/*.test.ts` (one
config, `vitest.config.ts`, node environment). It aliases `cloudflare:workers` to `worker/lib/test-cloudflare-workers.ts`
so the Worker (which exports the `Tail` object) imports in node. There are no SPA component tests: UI logic that needs
a test moves into `shared/` as a pure function. Before finishing: `npm test`, `npx tsc -b`, `npm run build`.

## What lives where
- Pure logic: next to its module, `x.ts` + `x.test.ts` (`shared/*.ts`, `shared/query/`, `shared/otlp/`,
  `worker/lib/tail/`, `worker/lib/ask/`, `worker/lib/monitors/notify.ts`). Pass `now`, random sources and `fetch` in
  rather than mocking globals where you can.
- Routes: `worker/lib/<area>-routes.test.ts`, the real app on the real migrations (`.claude/rules/api.md` → Route
  tests). Basin is `fakeBasin` stubbed as `fetch`; streams are `fakeStream`s (set `fail` to make `send()` throw); the
  tail is `fakeTail`; KV is `fakeKv` (set it as `CACHE` in `t.env`); R2 is `fakeR2` (`t.data`; `testEnv({ DATA: undefined })` for an install without it).
- CLI: `cli/src/api.test.ts` and `cli/src/parity.test.ts` (every route has a command, every command a tool).
- MCP: `worker/lib/mcp-server.test.ts` (`/mcp` through the Worker, a call of every tool), `cli/src/tools.test.ts` (a command and its
  tool send the same requests), `worker/lib/mcp-routes.test.ts` (the sign-in) and the units in `worker/lib/mcp/`. What a new tool needs: `.claude/rules/mcp.md`.
- Workers client: `otel/test/` (an injected recording `fetch`, a real Hono app, also on `@hono/node-server`, pino's
  browser and Node builds, fakes shaped like each SQL driver), and `otel/test/contract.test.ts`, which posts the package's output to the real ingest.
- Ingest decode/flatten run on recorded OTLP payloads in `shared/otlp/fixtures/` (an SDK's traces, a collector's logs
  and metrics). Fixtures are synthetic: no real hosts, ids, addresses or customer data.

## Rules
- Tests check structure and behaviour, never copy: assert codes, shapes, state and SQL clauses, not English sentences
  or labels.
- One behaviour per `it`, named for the behaviour (`'needs an existing project, by id or slug'`).
- Every new router covers its auth edges: anonymous 401, non-admin 404 on admin routes, foreign `Origin` 403 on cookie
  writes, missing (400) and unknown (404) project.
- Silence expected logs with `vi.spyOn(console, 'log' | 'error')` and restore in `afterEach`
  (`vi.unstubAllGlobals()`, `vi.restoreAllMocks()`).

## Parity fixtures
- `shared/query/match.fixtures.ts`: rows, ASTs and the expected match. Shared by `match.test.ts` (the tail matcher),
  `compile.test.ts` (the compiled `filterClauses` run on SQLite with Basin's json functions modelled) and
  `scripts/match-parity.ts` (Basin itself, needs `.dev.vars` credentials; not part of `npm test`). Add one for any new
  op or value rule.
- `cli/src/parity.test.ts`: routes vs commands vs MCP tools (`.claude/rules/cli.md`).

## Contrast tests
`shared/theme-contrast.test.ts` reads `src/theme.css` (`themeTokens`, `shared/contrast.ts`) and holds both themes to
WCAG AA: 4.5:1 for text, 3:1 for controls, focus rings (main and rail) and series on their surfaces, and the series
pairwise ΔEok ≥ 0.1; the `--span-*` tones likewise (≥ 0.12 from the error colour, body text ≥ 4.5:1 on their bar
tints, plain and hatched, and the tints ΔEok ≥ 0.035 apart). A new colour token needs a row there; a failing pair is fixed in `theme.css`, not in the test.
