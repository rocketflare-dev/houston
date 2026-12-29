// The model price list (`GET /api/llm/prices`): what Settings > Model prices and `houston prices` show, and how it is
// searched and sorted. Pure.
import { formatUsd } from './format.ts'
import type { LlmPrice, PriceSource } from './llm-usage.ts'
import { oneOf } from './query/cli-filters.ts'
import { matchesWords, MAX_TEXT, parseSort, sortParam, withParams, type SortState } from './table-view.ts'

/** One provider's own price for a model, in USD per 1M tokens. */
export type ModelPrice = LlmPrice & { provider: string; model: string }
export type { PriceSource }
/** `nextAt`: when the next sync is due (epoch ms); null before the first, or with syncing off (no `sources`). */
export type PriceSync = { sources: PriceSource[]; nextAt: number | null }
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

/** `5.6`, `5-6` and `5_6` are the same in a search. */
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]+/g, '-')

/** Names A to Z, prices highest first (or `reverse`); a price that isn't known is last either way. */
export function viewPrices(list: readonly ModelPrice[], v: PriceView): ModelPrice[] {
  const sign = v.reverse ? -1 : 1
  const { sort } = v
  const q = v.q.split(/\s+/).map((w) => plain(w).replace(/^-+|-+$/g, '')).join(' ').trim()
  const compare = (a: ModelPrice, b: ModelPrice) => {
    if (sort === 'model') return sign * byText(a.model, b.model)
    if (sort === 'provider') return sign * byText(providerLabel(a.provider), providerLabel(b.provider))
    const x = a[sort]
    const y = b[sort]
    return x === undefined || y === undefined ? Number(x === undefined) - Number(y === undefined) : sign * (y - x)
  }
  return list
    .filter((p) => (!v.provider || p.provider === v.provider) && matchesWords(plain(`${p.model} ${p.provider} ${providerLabel(p.provider)}`), q))
    .sort((a, b) => compare(a, b) || byText(a.model, b.model) || byText(a.provider, b.provider))
}

export const PRICES_LIMIT = 50
export const PRICES_SORT: PriceSort = 'model'

/** `prices [words] --provider --sort` as a view. */
export const priceViewFrom = (words: readonly string[], o: { provider?: string; sort: string }): PriceView => ({ q: words.join(' '), provider: o.provider?.toLowerCase() ?? '', sort: oneOf('--sort', o.sort, PRICE_SORTS), reverse: false })
/** `prices`: the first `n` of what the view finds; `of` is how many it does. */
export function pricesAnswer(r: ModelPricesResponse, v: PriceView, n: number): { answer: ModelPricesResponse; of: number } {
  const found = viewPrices(r.prices, v)
  return { answer: { ...r, prices: found.slice(0, n) }, of: found.length }
}

/** A price of 0 is a real one here (output that isn't billed, a free cache write); `–` is not known. */
export const priceText = (n: number | undefined) => formatUsd(n)

const DAY_MS = 24 * 3600_000
/** The sources no sync has worked for in over a day (they are daily, with an hour's grace): their prices are older than they should be. */
export const overdueSources = (sources: readonly PriceSource[], now: number) => sources.filter((s) => s.checkedAt !== null && now - s.checkedAt > DAY_MS + 3600_000)
/** When every source had been synced: the oldest of them. null while one never has. */
export const syncedAt = (sources: readonly PriceSource[]) => (sources.length && sources.every((s) => s.checkedAt !== null) ? Math.min(...sources.map((s) => s.checkedAt!)) : null)
export const namesOf = (sources: readonly PriceSource[]) => sources.map((s) => s.name).join(' and ')
