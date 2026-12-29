// The model price list (`GET /api/llm/prices`): what Settings > Model prices and `houston prices` show, and how it is
// searched and sorted. Pure.
import { formatUsd } from './format.ts'
import type { LlmPrice } from './llm-usage.ts'
import { matchesWords, MAX_TEXT, parseSort, sortParam, withParams, type SortState } from './table-view.ts'

/** One provider's own price for a model, in USD per 1M tokens. */
export type ModelPrice = LlmPrice & { provider: string; model: string }
export type PriceSync = {
  /** Where the fetched prices come from; null when fetching is off. */
  host: string | null
  /** The last sync that worked, and when the next one is due (epoch ms); null before the first, or with fetching off. */
  checkedAt: number | null
  nextAt: number | null
  /** The day the built-in table was read from the providers' pages. */
  builtIn: string
}
export type ModelPricesResponse = { prices: ModelPrice[]; sync: PriceSync }

const LABELS: Record<string, string> = {
  anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Google Gemini', vertex: 'Google Vertex AI', cloudflare: 'Cloudflare Workers AI', bedrock: 'AWS Bedrock',
  azure: 'Azure OpenAI', azure_ai: 'Azure AI', mistral: 'Mistral', cohere: 'Cohere', xai: 'xAI', deepseek: 'DeepSeek', groq: 'Groq',
}
export const providerLabel = (p: string) => (Object.hasOwn(LABELS, p) ? LABELS[p] : p)

export const PRICE_SORTS = ['model', 'provider', 'input', 'cacheRead', 'cacheWrite', 'output'] as const
export type PriceSort = (typeof PRICE_SORTS)[number]
/** `provider`: '' for all of them. */
export type PriceView = SortState<PriceSort> & { q: string; provider: string }

export function parsePriceView(search: string): PriceView {
  const p = new URLSearchParams(search)
  return { q: (p.get('q') ?? '').slice(0, MAX_TEXT), provider: p.get('provider') ?? '', ...parseSort(p.get('sort'), PRICE_SORTS, 'model') }
}
export const withPriceView = (search: string, v: PriceView) => withParams(search, { q: v.q, provider: v.provider, sort: sortParam(v, 'model') })
export function pricesHref(v: PriceView): string {
  const q = withPriceView('', v)
  return `/settings/prices${q ? `?${q}` : ''}`
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Names A to Z, prices highest first (or `reverse`); a price that isn't known is last either way. */
export function viewPrices(list: readonly ModelPrice[], v: PriceView): ModelPrice[] {
  const sign = v.reverse ? -1 : 1
  const { sort } = v
  const compare = (a: ModelPrice, b: ModelPrice) => {
    if (sort === 'model') return sign * byText(a.model, b.model)
    if (sort === 'provider') return sign * byText(providerLabel(a.provider), providerLabel(b.provider))
    const x = a[sort]
    const y = b[sort]
    return x === undefined || y === undefined ? Number(x === undefined) - Number(y === undefined) : sign * (y - x)
  }
  return list
    .filter((p) => (!v.provider || p.provider === v.provider) && matchesWords(`${p.model} ${p.provider} ${providerLabel(p.provider)}`, v.q))
    .sort((a, b) => compare(a, b) || byText(a.model, b.model) || byText(a.provider, b.provider))
}

/** A price of 0 is a real one here (output that isn't billed, a free cache write); `–` is not known. */
export const priceText = (n: number | undefined) => formatUsd(n)

const DAY_MS = 24 * 3600_000
/** No sync has worked for over a day (they are daily, with an hour's grace): the prices are older than they should be. */
export const syncOverdue = (s: PriceSync, now: number) => s.checkedAt !== null && now - s.checkedAt > DAY_MS + 3600_000
