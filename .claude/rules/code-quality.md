---
paths:
  - "**/*.ts"
  - "**/*.tsx"
  - "**/*.mjs"
  - "**/*.md"
  - "**/*.sql"
  - "**/*.json"
  - "**/*.jsonc"
---

# Code Quality

## Before you finish
`npm test`, `npx tsc -b` and `npm run build` pass. There is no linter: the style below is the reviewer's checklist.

## Style
- No semicolons, single quotes, 2-space indent, trailing commas where multi-line. Long lines are fine when they read
  as one thought; break before ~120 columns otherwise.
- Comments are terse and say why, or what a reader can't see (a Basin quirk, a security reason). A file starts with a
  one- to three-line comment on what it owns. No commented-out code.
- daisyUI classes in the SPA; colour literals only in `src/theme.css` (`.claude/rules/ui.md`).

## TypeScript
- Strict. Five tsconfigs under `tsc -b`: `tsconfig.app.json` (`src/`, `shared/`), `tsconfig.worker.json` (`worker/`,
  `shared/`, generated `Env`), `tsconfig.node.json` (configs, `scripts/`), `cli/tsconfig.json` and `otel/tsconfig.json`
  (`otel/src/` imports end in `.ts`; the build rewrites them).
- Relative imports in `shared/`, `scripts/` and `cli/src/` end in `.ts`: scripts run under
  `node --experimental-strip-types`, which needs the extension, and `shared/` is loaded by them. Imports of `worker/`
  code (bundled, from `cli/src/parity.test.ts` and `scripts/cli-parity.ts`) stay extensionless. In `worker/` and `src/`
  imports are extensionless, except a `worker/` file a script loads under node (`compile.ts` imports `ast.ts` with the
  extension; keep it).
- Infer types from zod (`z.infer`) for the AST and monitor specs; `shared/types.ts` holds the shapes the API and the
  SPA share, `shared/query/responses.ts` the query and monitor route bodies (the Worker checks its `c.json` against
  them with `satisfies`; the SPA and the CLI import them). `Env` comes from `npm run cf-typegen`, never by hand.
- `shared/` imports nothing from `worker/`, `src/` or `cli/`, and no runtime-specific APIs: it runs in the Worker, the
  browser and node.

## Where code goes
- Pure logic goes in `shared/` (used by more than the Worker) or `worker/lib/` (Worker only), each with a vitest test.
  Route files (`worker/*.ts`) parse, authorise, call `lib/`, answer. Components render; their logic moves to `shared/`.
- One module owns each concern: SQL for Basin (`compile.ts`), model calls (`model.ts`), sessions
  (`auth/session.ts`), the filter syntax (`cli-filters.ts`). Extend the owner rather than adding a second.

## Public repo hygiene
- No secrets, account or resource ids, real email addresses, hostnames or the production domain, in code, comments,
  tests, fixtures, docs or commit messages. Placeholders: `example.com`, `houston.example.com`, zero ids,
  `<account id>`.
- Clean room: don't name other products the design draws on, or people and customers. Describe behaviour in houston's
  own terms.
- Secrets live in `.dev.vars` (gitignored) or `wrangler secret put`; real deploy values in `deploy.jsonc`
  (gitignored). Never log a token, key or webhook URL; show prefixes only.
