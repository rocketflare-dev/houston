// What a gen_ai call costs: a small built-in table of USD per 1M input and output tokens, merged under the
// app's own `genAiPricing`, looked up by model id (exact, then with provider prefixes and version or date suffixes
// cut). An unknown model has no price, and no cost is recorded for it: never a guess.

/** USD per 1M tokens. Cached and reasoning tokens are billed at these too unless the app's table says otherwise. */
export interface GenAiPrice {
  input: number
  output: number
}

/** Prices by model id. */
export type GenAiPricing = Record<string, GenAiPrice>

/**
 * List prices, standard tier (not batch, not cached, the base context tier), read from each provider's public
 * pricing page on 2026-11-29: Anthropic's API pricing docs, OpenAI's API pricing docs, the Gemini API pricing page
 * (gemini-4-carbon at the rate that applies from 2026-12-01) and the Workers AI pricing page. Prices change: pass
 * `genAiPricing` to correct or extend them.
 */
export const DEFAULT_GEN_AI_PRICING: GenAiPricing = {
  // anthropic
  'claude-fable-5-2': { input: 8, output: 40 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  // openai
  'gpt-6.2-astra': { input: 8, output: 40 },
  'gpt-6.2-sol': { input: 2, output: 10 },
  'gpt-6.1-terra': { input: 1, output: 5 },
  'gpt-6-luna': { input: 0.1, output: 0.5 },
  'gpt-5': { input: 1.25, output: 10 },
  'gpt-5-mini': { input: 0.25, output: 2 },
  'gpt-5-nano': { input: 0.05, output: 0.4 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'text-embedding-3-small': { input: 0.02, output: 0 },
  'text-embedding-3-large': { input: 0.13, output: 0 },
  // gemini
  'gemini-4-neon': { input: 3, output: 15 },
  'gemini-4-carbon': { input: 4, output: 20 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  // workers ai
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { input: 0.293, output: 2.253 },
  '@cf/meta/llama-3.1-8b-instruct': { input: 0.282, output: 0.827 },
  '@cf/meta/llama-3.1-8b-instruct-fp8-fast': { input: 0.045, output: 0.384 },
  '@cf/meta/llama-4-scout-17b-16e-instruct': { input: 0.27, output: 0.85 },
  '@cf/openai/gpt-oss-120b': { input: 0.35, output: 0.75 },
  '@cf/openai/gpt-oss-20b': { input: 0.2, output: 0.3 },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { input: 0.351, output: 0.555 },
  '@cf/qwen/qwen3-30b-a3b-fp8': { input: 0.051, output: 0.335 },
  '@cf/google/gemma-3-12b-it': { input: 0.345, output: 0.556 },
  '@cf/baai/bge-m3': { input: 0.012, output: 0 },
  '@cf/baai/bge-base-en-v1.5': { input: 0.067, output: 0 },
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

function valid(price: GenAiPrice | undefined): price is GenAiPrice {
  return !!price && Number.isFinite(price.input) && Number.isFinite(price.output) && price.input >= 0 && price.output >= 0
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

/** USD for a call's tokens at `price`. */
export function costOf(price: GenAiPrice, inputTokens: number, outputTokens: number): number {
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000
}
