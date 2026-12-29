import { describe, expect, it } from 'vitest'
import { parsePriceView, pricesHref, syncOverdue, viewPrices, type ModelPrice } from './model-prices.ts'

const price = (provider: string, model: string, input: number, cacheRead?: number): ModelPrice => ({ provider, model, input, output: input * 5, ...(cacheRead !== undefined && { cacheRead }), from: 'fetched' })
const LIST = [price('openai', 'model-b', 2, 0.1), price('cloudflare', '@cf/x/model-a', 0.2), price('anthropic', 'model-c', 5, 0.5)]
const models = (search: string) => viewPrices(LIST, parsePriceView(search)).map((p) => p.model)

describe('the price list', () => {
  it('is searched by every word, in the model or its provider', () => {
    expect(models('?q=MODEL')).toHaveLength(3)
    expect(models('?q=workers+model-a')).toEqual(['@cf/x/model-a'])
    expect(models('?q=model&provider=openai')).toEqual(['model-b'])
    expect(models('?q=nothing')).toEqual([])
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

it('a sync is overdue an hour after the day is up, never before the first', () => {
  const s = { host: 'prices.example.com', checkedAt: 0, nextAt: 0, builtIn: '2026-12-26' }
  expect(syncOverdue(s, 25 * 3600_000)).toBe(false)
  expect(syncOverdue(s, 25 * 3600_000 + 1)).toBe(true)
  expect(syncOverdue({ ...s, checkedAt: null }, 1e15)).toBe(false)
})
