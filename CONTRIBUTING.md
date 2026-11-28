# Contributing

Issues and pull requests are welcome.

- Run `npm test`, `npx tsc -b` and `npm run build` before opening a PR.
- Pure logic goes in `shared/` or `worker/lib/` with a vitest test. Route tests run on the real migrations
  through the node:sqlite D1 stand-in (`worker/lib/test-d1.ts`).
- Tests check structure and behaviour, not copy.
- Schema changes are new numbered files in `migrations/`.
- Style: no semicolons, single quotes, 2-space indent, terse comments. `CLAUDE.md` has the rest of the conventions.
- This repo is public: no secrets, and no personal or customer details in code, tests, fixtures or commits.

By contributing you agree your work is released under the MIT licence.
