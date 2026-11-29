# Notebooks: model benchmark

`scripts/notebook-bench.ts` sends 11 questions to the notebook agent (`POST /api/cube/agent/chat`) on a dev server, with
the real cubes on Basin and the seeded demo data in two projects, cross-project, over the last 24 hours. Each answer
is the whole conversation: the model calls tools (`execute_query`, `add_markdown`, `add_portlet`, …) for up to 8
turns, then closes with a short answer. It is scored on:

- **Valid calls**: tool calls that parsed and that drizzle-cube accepted (a known tool, arguments that validate).
- **Queries ran**: `execute_query` calls that returned rows rather than an error (a Basin error counts as a miss).
- **Charted**: questions where it added at least one chart.
- **Checks right**: per-question checks, such as the members it should query (`Spans.p95DurationMs` by
  `Spans.service`), a time series where one is asked for, a filter on the named service or metric, the top error
  service named in the answer, and no `dateRange` of its own when asked about last month (it should say the window
  is the top bar's).
- **Failed**: questions that ended on an error (out of output tokens, model unavailable).

Turns and time are medians per question; time is the whole conversation, model and queries.

Run on 2026-11-29 with the dev `AI` binding (remote), one run per model, `NOTEBOOK_MAX_TOKENS` 8192:

| Model | Valid calls | Queries ran | Charted | Checks right | Failed | Turns | Time |
|---|---|---|---|---|---|---|---|
| `@cf/deepseek-ai/deepseek-v4.1-flash-1017` | 100% (159) | 89% (76) | 10/11 | 93% | 0 | 8 | 47 s |
| `@cf/google/gemma-4-26b-a4b-it` | 95% (40) | 92% (12) | 7/11 | 96% | 2 | 4 | 55 s |
| `@cf/mistralai/mistral-small-3.1-24b-instruct` | 100% (96) | 92% (36) | 10/11 | 86% | 0 | 8 | 44 s |
| `@cf/zai-org/glm-5.3` | 100% (88) | 78% (45) | 8/11 | 79% | 2 | 6 | 43 s |
| `@cf/qwen/qwen3.8-27b` | 100% (71) | 81% (32) | 11/11 | 79% | 0 | 3 | 85 s |
| `@cf/thinkingmachines/inkling-2-small` | 77% (44) | 71% (34) | 4/11 | 68% | 5 | 3 | 5 s |
| `@cf/openai/gpt-oss-120b` | 100% (50) | 72% (18) | 9/11 | 64% | 0 | 5 | 15 s |
| `@cf/zai-org/glm-4.7-flash` | 100% (57) | 56% (27) | 9/11 | 46% | 1 | 4 | 52 s |
| `@cf/meta/llama-4-scout-17b-16e-instruct` | - (0) | - (0) | 0/11 | 4% | 2 | 1 | 7 s |

**Default: `@cf/deepseek-ai/deepseek-v4.1-flash-1017`.** It got the most right with nothing failed: every call valid,
nine queries in ten ran, a chart for 10 of 11 questions, and its two misses were member choices (no `Metrics.name` for "which
metrics", no duration measure for "slowest database operations"). It queries a lot (7 a question) and often
uses all 8 turns, so it is not the fastest; the time is mostly Basin round trips. Mistral Small is a close second
(86%, about as fast) and the fallback if DeepSeek is unavailable. Gemma scored the best checks on the questions it
finished, but ran out of output tokens twice and sent unparsable `add_portlet` arguments. Kimi models aren't in the
Workers AI catalog with function calling; Qwen3 30B (`qwen3-30b-a3b-fp8`) isn't either.

## What they miss
- **Out of output tokens.** Reasoning models (GLM 5.3, Gemma) spend part of `max_tokens` thinking; a long
  `add_markdown` or `save_as_dashboard` (every portlet in one call) then stops part-way. 4096 was too small for "Save
  as dashboard" with GLM 5.3 in the browser check; 8192 still runs out now and then.
- **Basin errors.** `json_get_str() argument 1 exceeds the maximum byte length` on some attribute dimensions
  (`Spans.errorType` over large attribute blobs). The models recover by trying another member.
- **No tool calls.** Llama 4 Scout answered in plain text without calling a tool. Inkling 2 Small invented query modes
  (funnel, flow and retention keys on regular questions) and was often unavailable.
- **Asked about last month.** Most say the window is 24 hours and point to the top bar; Mistral and Gemma answered for
  the window without saying so, and GLM 4.7 Flash sent its own `dateRange` (clipped, with the window note).

## Rerunning
`node --experimental-strip-types scripts/notebook-bench.ts --models @cf/a,@cf/b [--only 3,7] [--user a]` with
`npm run dev` up and real Basin data (`scripts/seed.ts --minutes 15` if it is stale). Dev mode lets the
`X-Houston-Model` header pick the model; the bench user (and its `ask_calls`) is deleted afterwards. A question costs
several Workers AI calls (one per turn) plus its Basin queries.
