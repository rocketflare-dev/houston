# Ask: model benchmark

`scripts/ask-bench.ts` sends 28 questions to `POST /api/query/ask` on a dev server and scores each answer against the
query shape it expects. The questions cover the seeded demo data (`scripts/seed.ts`): time phrases, severity,
services, routes, status codes, latency percentiles, group-bys, three refinements of a query already on screen, and one off-topic question that should be refused (the
tool's `unanswerable` reason, answered as 422).
Each question has a list of checks, for example signal, a filter on a field with an accepted op and value, the
aggregate, the group-by set or the time range. A question counts as right only when every check passes. The user's
zone is `America/New_York`, so "today" and "yesterday" need a real offset. The model sees the prompt the app sends:
fields, top values and attribute keys from the demo project.

Run on 2026-11-28 with the dev `AI` binding (remote), two runs per model, 27 questions (before the off-topic one):

| Model | Valid | All checks right | Checks right | Repaired | p50 | p95 |
|---|---|---|---|---|---|---|
| `@cf/zai-org/glm-4.7-flash` | 54/54 | 47/54 | 95% | 1 | 4.6 s | 19.0 s |
| `@cf/openai/gpt-oss-20b` | 53/54 | 50/54 | 96% | 0 | 2.2 s | 5.0 s |
| `@cf/openai/gpt-oss-120b` | 54/54 | 52/54 | 98% | 0 | 4.7 s | 8.8 s |
| `@cf/mistralai/mistral-small-3.1-24b-instruct` | 54/54 | 52/54 | 99% | 0 | 2.2 s | 3.4 s |

After the off-topic question and the tool's `unanswerable` flag were added, a single Mistral run (28 questions) got
28/28 valid and 27/28 all checks right, 2.4 s p50 and 3.7 s p95. It refused the off-topic question and nothing else;
the only miss was #19 again. The other models were not re-run.

Latency is the model's time per question, including a repair round when there was one. It doesn't include the hint
lookups. Those come from the 5-minute facet cache or take one parallel round of Basin queries (about 2 s) when the
cache is cold.

**Default: `@cf/mistralai/mistral-small-3.1-24b-instruct`.** It ties gpt-oss-120b on accuracy at half its latency, and
it has the lowest p95. Its only miss was #19 in both runs, the hardest case (below). gpt-oss-20b is as fast at p50 but
answered one question with no valid query. GLM 4.7 Flash costs the least per token, but its p95 is slow and it
sometimes adds an aggregate nobody asked for. The prompt is about 3k tokens, so a question costs about $0.001 on any
of these.

## What they miss
- #19 "unique users signing in, by sign-in method": the key is `attr.method`, which only login logs carry. It is rarely
  in the 100-row key sample, so models guess (`attr.auth.method`, `http_method`). The chips show the guess, and the
  user can fix it before Apply.
- "server errors on …": some models count them instead of listing them, or use span `status` instead of
  `http_status ≥ 500`.
- GLM sometimes reads "errors yesterday" as spans over two days, and in an earlier run it reversed "slower than"
  (`lt`). The prompt has a rule for the second now.

## Triage (four questions, first prompt)
Left out after a first pass on #1, #7, #12 and #25:
- `@cf/meta/llama-4-scout-17b-16e-instruct`: filled in only the required properties (no filters, no aggregate). After
  every property was made required it got 3/4, and its repair turn repeated the same mistake.
- `@cf/google/gemma-4-26b-a4b-it`: right, but 12–15 s.
- `@cf/qwen/qwen3.8-27b`: right, but 15–18 s.

## Prompt changes the benchmark drove
- Every `build_query` property is required, with explicit nones (`[]`, `''`, `null`). Before this, several models
  dropped `groupBy` ("p95 by service" came back without the group).
- `agg` comes before `groupBy` in the schema.
- The start of today and yesterday are given as ISO times with the user's offset. Models used to get 9am local wrong,
  or read "yesterday" as the last 24 hours.
- GLM sometimes returns its native `<arg_key>…</arg_key><arg_value>…</arg_value>` call text as the arguments string.
  `runModel` parses it.

## Re-running
```
npm run dev                                                    # and the seeder: scripts/seed.ts --follow
node --experimental-strip-types scripts/ask-bench.ts --runs 2 --models @cf/a,@cf/b
```
The script creates a bench user and session in local D1 and deletes them when it ends (^C too). The per-user rate
limit applies (`ASK_RATE_PER_MIN`), and the script waits out 429s. List candidates with
`npx wrangler ai models list --json` and look for `function_calling: true`.
