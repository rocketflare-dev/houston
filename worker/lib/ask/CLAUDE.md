# worker/lib/ask/

Ask ("Describe what you want to see"): a question in plain words → a proposed query AST. The model never writes SQL
and the query isn't run here. Route `worker/ask.ts`, model access `worker/lib/model.ts`, page side `shared/ask.ts` and
`src/components/AskBar.tsx`, CLI `houston ask`.

## Files
- `ask.ts`: one question → one validated AST. The model must call `build_query`; its arguments are tidied
  (`tidyArgs`: drop explicit nones, ISO → ms, numeric strings on number columns to numbers, eq + list → in), then
  `querySchema`. Invalid: one repair turn with the zod issues, then a reason. A non-null `unanswerable` means 422 at
  once (no repair).
- `prompt.ts`: the system prompt and the `build_query` tool (JSON Schema from zod `buildQueryArgs`: `queryObject`'s
  fields, logs|spans, absolute times as ISO strings, every property required with explicit nones, `unanswerable`: null
  or a reason). Contents: fields per signal with types and notes, promoted aliases, top values of `FACET_FIELDS` and
  attr/res keys, now in UTC and the user's zone, the current query, two examples. Nothing about the project, user or
  server.
- `context.ts`: those hints, through `worker/lib/facets.ts` (`topValues` for the fields, window `24h`; `cachedValues`
  for the keys from the newest 100 rows under field `@keys`, window `1h`): cached or fresh from Basin, within a 5 s
  budget: whatever isn't ready is left out, and a failed lookup is no hint (logged unless `not_configured`).
- `calls.ts`: the rate limit and call log (`ask_calls`): the row is written before the model runs so concurrent
  requests count; outcome pending|ok|repaired|failed|refused|error; kept 30 days. `kind` is `ask` or `notebook` (the
  notebook agent, `worker/lib/cube/CLAUDE.md`; cross-project with a NULL project, and its `turns`): each kind has its
  own `ASK_RATE_PER_MIN` budget.

## Models (`worker/lib/model.ts`)
`runModel` / `modelRunner(env)` is the only way to call a model: dispatches on the id prefix (`@cf/` → the `AI`
binding; anything else `ModelError('unsupported_model')`), returns `{ text, toolCalls: [{ name, arguments (parsed) }],
ms, finish?, usage? }` from either Workers AI shape (OpenAI-style `choices`, or `{response, tool_calls}`; also the
`<arg_key>/<arg_value>` text some models leak, or the Responses `{ output: [...] }` shape). Messages may carry
tool calls (assistant) and tool results (`role: 'tool'`, `toolCallId`) for multi-turn tool use (the notebook agent);
calls without an id get a unique `call_<n>`. `AI_MODEL` picks the model (default `DEFAULT_MODEL` in
`worker/ask.ts`), chosen with `scripts/ask-bench.ts` (results in `docs/ask-bench.md`).

## Route (`POST /api/query/ask?project=`, session)
`{ question ≤ 500, signal?, timeRange?, current?, timeZone? }` → `{ query, explanation?, meta }`. 400 bad input, 422
`unanswerable` (`message` is the plain reason: the model's own when it refuses, else why validation failed), 429
`rate_limited` (`ASK_RATE_PER_MIN`, default 20 per user per minute, `Retry-After`), 503
`model_unavailable` | `model_unsupported`. Dev mode only: the body may pick `model` (the benchmark).

## UI
⌘K / Ctrl K on the Explorer and Tail. The page's query goes as `current` unless nothing is narrowed (then only its
range). The answer is a proposal (signal, range, FilterBar chips, AggControls) edited in place, then Apply (navigates)
or Discard / Esc. On the Tail the aggregate is dropped, with a note. No "AI" wording.

## Testing
`ask.test.ts` and `prompt.test.ts` with a scripted model (no network); `worker/lib/ask-routes.test.ts`,
`worker/lib/model.test.ts`. Quality against real models is the benchmark, not `npm test`.
