import { describe, expect, it } from 'vitest'
import { parsePriceView, pricesAnswer, pricesHref, priceViewFrom, overdueSources, syncedAt, viewPrices, type ModelPrice } from './model-prices.ts'

const price = (provider: string, model: string, input: number, cacheRead?: number): ModelPrice => ({ provider, model, input, output: input * 5, ...(cacheRead !== undefined && { cacheRead }) })
const LIST = [price('openai', 'model-b', 2, 0.1), price('cloudflare', '@cf/x/model-a', 0.2), price('anthropic', 'model-c', 5, 0.5)]
const models = (search: string) => viewPrices(LIST, parsePriceView(search)).map((p) => p.model)

describe('the price list', () => {
  it('is searched by every word, in the model or its provider', () => {
    expect(models('?q=MODEL')).toHaveLength(3)
    expect(models('?q=workers+model-a')).toEqual(['@cf/x/model-a'])
    expect(models('?q=model&provider=openai')).toEqual(['model-b'])
    expect(models('?q=nothing')).toEqual([])
  })

  it('takes a full stop and a dash as the same, either way round', () => {
    const list = [price('anthropic', 'claude-opus-5-6', 4), price('openai', 'gpt-6.3-astra', 8), price('cloudflare', '@cf/x/model-a', 1)]
    const found = (q: string) => viewPrices(list, { ...parsePriceView(''), q }).map((p) => p.model)
    for (const q of ['opus 5.6', 'opus-5-6', 'Opus 5.']) expect(found(q), q).toEqual(['claude-opus-5-6'])
    for (const q of ['gpt 6.3', 'gpt-6-3']) expect(found(q), q).toEqual(['gpt-6.3-astra'])
    expect(found('@cf/x')).toEqual(['@cf/x/model-a'])
    for (const q of ['', ' ', '-']) expect(found(q), q).toHaveLength(3)
  })

  it('sorts names A to Z and prices highest first, unknown ones last either way', () => {
    expect(models('')).toEqual(['@cf/x/model-a', 'model-b', 'model-c'])
    expect(models('?sort=input')).toEqual(['model-c', 'model-b', '@cf/x/model-a'])
    expect(models('?sort=-input')).toEqual(['@cf/x/model-a', 'model-b', 'model-c'])
    expect(models('?sort=cacheRead')).toEqual(['model-c', 'model-b', '@cf/x/model-a'])
    expect(models('?sort=-cacheRead')).toEqual(['model-b', 'model-c', '@cf/x/model-a'])
  })

  it('keeps its state in the URL, defaults left out', () => {
    expect(pricesHref(parsePriceView('?sort=nonsense'))).toBe('/settings/prices')
    const v = { q: 'a b', provider: 'openai', sort: 'output', reverse: true } as const
    expect(parsePriceView(pricesHref(v).split('?')[1])).toEqual(v)
  })
})

it('a source is overdue an hour after the day is up, never before its first sync', () => {
  const [old, never] = [{ name: 'a.example.com', host: 'a.example.com', checkedAt: 0 }, { name: 'b.example.com', host: 'b.example.com', checkedAt: null }]
  expect(overdueSources([old, never], 25 * 3600_000)).toEqual([])
  expect(overdueSources([old, never], 25 * 3600_000 + 1)).toEqual([old])
  expect([syncedAt([old, never]), syncedAt([old, { ...old, checkedAt: 5 }]), syncedAt([])]).toEqual([null, 0, null])
})

it('the command’s list: searched, sorted, cut, with how many matched', () => {
  const r = { prices: LIST, sync: { sources: [], nextAt: null } }
  expect(pricesAnswer(r, priceViewFrom(['model'], { sort: 'input' }), 1)).toEqual({ answer: { ...r, prices: [LIST[2]] }, of: 3 })
  expect(pricesAnswer(r, priceViewFrom([], { provider: 'OpenAI', sort: 'model' }), 5)).toEqual({ answer: { ...r, prices: [LIST[0]] }, of: 1 })
  expect(() => priceViewFrom([], { sort: 'odd' })).toThrow()
})
