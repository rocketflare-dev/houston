// What a gen_ai call costs: a small built-in table of USD per 1M tokens, merged under the
// app's own `genAiPricing`, looked up by model id (exact, then with provider prefixes and version or date suffixes
// cut). An unknown model has no price, and no cost is recorded for it: never a guess.

/** USD per 1M tokens. */
export interface GenAiPrice {
  /** Input tokens that weren't cached. */
  input: number
  output: number
  /** Input tokens read from the provider's prompt cache. Without it they have no price, and are left out of the cost. */
  cacheRead?: number
  /** Input tokens written to the cache (the shortest lifetime's price). Without it, as `cacheRead`. */
  cacheWrite?: number
}

/** Prices by model id. */
export type GenAiPricing = Record<string, GenAiPrice>

/** The day the built-in prices were read. */
export const GEN_AI_PRICING_DATE = '2026-12-26'

/**
 * List prices, standard tier (not batch, the base context tier: some models cost more for long prompts), read from
 * each provider's public pricing page on GEN_AI_PRICING_DATE: Anthropic's API pricing docs, OpenAI's API pricing docs
 * (the gpt-5 family, no longer there, from its model pages), the Gemini API pricing page and the Workers AI pricing
 * page. A model without a cache price has none listed. Known to change: gemini-3.8-flash doubles on 2027-01-01, and
 * Gemini 4 cache writes are charged for from 2027-01-12. Pass `genAiPricing` to correct or extend them.
 */
export const DEFAULT_GEN_AI_PRICING: GenAiPricing = {
  // anthropic (cache writes: 5 minutes)
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  // openai (cache writes: 30 minutes)
  'gpt-6.3-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6.1-terra': { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  'gpt-6-astra': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075 },
  'text-embedding-3-small': { input: 0.02, output: 0 },
  'text-embedding-3-large': { input: 0.13, output: 0 },
  // gemini
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15 },
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheRead: 0.075 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cacheRead: 0.03 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.01 },
  // workers ai
  '@cf/zai-org/glm-5.3': { input: 1.4, output: 4.4, cacheRead: 0.26 },
  '@cf/zai-org/glm-5.3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03 },
  '@cf/zai-org/glm-5.2': { input: 1.4, output: 4.4, cacheRead: 0.26 },
  '@cf/zai-org/glm-4.7-flash': { input: 0.06, output: 0.4 },
  '@cf/moonshotai/kimi-k2.7-code': { input: 0.95, output: 4, cacheRead: 0.19 },
  '@cf/moonshotai/kimi-k2.6': { input: 0.95, output: 4, cacheRead: 0.16 },
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214': { input: 0.3, output: 1.2, cacheRead: 0.006 },
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': { input: 0.3, output: 1.2, cacheRead: 0.006 },
  '@cf/deepseek-ai/deepseek-v4-pro-0813': { input: 1.32, output: 3.96, cacheRead: 0.044 },
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { input: 0.293, output: 2.253 },
  '@cf/meta/llama-3.1-8b-instruct': { input: 0.282, output: 0.827 },
  '@cf/meta/llama-3.1-8b-instruct-fp8-fast': { input: 0.045, output: 0.384 },
  '@cf/meta/llama-4-scout-17b-16e-instruct': { input: 0.27, output: 0.85 },
  '@cf/openai/gpt-oss-120b': { input: 0.35, output: 0.75 },
  '@cf/openai/gpt-oss-20b': { input: 0.2, output: 0.3 },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { input: 0.351, output: 0.555 },
  '@cf/qwen/qwen3-30b-a3b-fp8': { input: 0.051, output: 0.335 },
  '@cf/google/gemma-4-26b-a4b-it': { input: 0.1, output: 0.3 },
  '@cf/google/gemma-3-12b-it': { input: 0.345, output: 0.556 },
  '@cf/baai/bge-m3': { input: 0.012, output: 0 },
  '@cf/baai/bge-small-en-v1.5': { input: 0.02, output: 0 },
  '@cf/baai/bge-base-en-v1.5': { input: 0.067, output: 0 },
  '@cf/baai/bge-large-en-v1.5': { input: 0.204, output: 0 },
  '@cf/baai/bge-reranker-base': { input: 0.003, output: 0 },
}

// a provider or gateway prefix (`models/`, `openai/`, Bedrock's `us.anthropic.`) and a version or date suffix
// (`-20250929`, `@20250929`, `-2024-08-06`, `-latest`, `-001`, `-v1:0`); `@cf/…` ids are kept whole
const PREFIX = /^(?:models\/|(?:anthropic|openai|google|gemini|vertex_ai)\/|(?:[a-z]{2,4}\.)?anthropic\.)/
const SUFFIX = /(?:-v\d+(?::\d+)?|[-@]\d{8}|-\d{4}-\d{2}-\d{2}|-latest|-\d{3})$/

/** A model id reduced to the form the tables are keyed by: lowercase, no provider prefix, no version or date suffix. */
export function normaliseModel(model: string): string {
  let id = model.trim().toLowerCase()
  if (!id.startsWith('@cf/')) id = id.replace(PREFIX, '')
  for (let next = id.replace(SUFFIX, ''); next !== id && next !== ''; next = id.replace(SUFFIX, '')) id = next
  return id
}

const amount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
function valid(p: GenAiPrice | undefined): p is GenAiPrice {
  return !!p && amount(p.input) && amount(p.output) && (p.cacheRead === undefined || amount(p.cacheRead)) && (p.cacheWrite === undefined || amount(p.cacheWrite))
}

/** A lookup over the app's table merged over the defaults: exact id first (the app's, then the defaults'), then normalised. */
export function pricingLookup(overrides: GenAiPricing = {}): (model: string | undefined) => GenAiPrice | undefined {
  const exact = new Map<string, GenAiPrice>()
  const normal = new Map<string, GenAiPrice>()
  for (const table of [DEFAULT_GEN_AI_PRICING, overrides]) {
    for (const [id, price] of Object.entries(table)) {
      if (!valid(price)) continue
      exact.set(id, price)
      normal.set(normaliseModel(id), price)
    }
  }
  const cache = new Map<string, GenAiPrice | undefined>()
  return (model) => {
    if (!model) return undefined
    if (cache.has(model)) return cache.get(model)
    const price = exact.get(model) ?? normal.get(normaliseModel(model))
    if (cache.size < 1_000) cache.set(model, price)
    return price
  }
}

/** A call's tokens, each counted once: `input` is what neither came from the cache nor went into it. */
export interface GenAiTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/**
 * One call's tokens from what its span reports. Some senders count cached tokens in the input tokens and some don't:
 * input at least as large as the cached ones is taken to include them. So a sender that leaves them out is read wrongly
 * when a call has more uncached input than cached, and its cost comes out too low. Per call only: sums mix the two.
 */
export function splitTokens(input = 0, output = 0, cacheRead = 0, cacheWrite = 0): GenAiTokens {
  const cached = cacheRead + cacheWrite
  return { input: input >= cached ? input - cached : input, output, cacheRead, cacheWrite }
}

/**
 * USD for tokens at `price`. Cached tokens without a cache price are never billed at another one: they are left out
 * and counted in `unpriced`, which makes `usd` a floor. `usd` is null when that leaves nothing to price.
 */
export function costOf(price: GenAiPrice, t: GenAiTokens): { usd: number | null; unpriced: number } {
  const unpriced = (price.cacheRead === undefined ? t.cacheRead : 0) + (price.cacheWrite === undefined ? t.cacheWrite : 0)
  if (unpriced > 0 && unpriced === t.input + t.output + t.cacheRead + t.cacheWrite) return { usd: null, unpriced }
  return { usd: (t.input * price.input + t.output * price.output + t.cacheRead * (price.cacheRead ?? 0) + t.cacheWrite * (price.cacheWrite ?? 0)) / 1_000_000, unpriced }
}
