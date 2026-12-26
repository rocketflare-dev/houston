// Model prices: the built-in table, the app's table over it, id matching (exact, then normalised) and no guesses.
import { describe, expect, it } from 'vitest'
import { costOf, DEFAULT_GEN_AI_PRICING, normaliseModel, pricingLookup, splitTokens } from '../src/pricing.ts'

describe('normaliseModel', () => {
  it('cuts date and version suffixes', () => {
    expect(normaliseModel('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5')
    expect(normaliseModel('claude-sonnet-4-5@20250929')).toBe('claude-sonnet-4-5')
    expect(normaliseModel('gpt-4o-mini-2024-07-18')).toBe('gpt-4o-mini')
    expect(normaliseModel('gemini-2.5-flash-lite-001')).toBe('gemini-2.5-flash-lite')
    expect(normaliseModel('gpt-5-latest')).toBe('gpt-5')
  })

  it('cuts provider and gateway prefixes, lowercased', () => {
    expect(normaliseModel('models/gemini-4-neon')).toBe('gemini-4-neon')
    expect(normaliseModel('openai/GPT-4o')).toBe('gpt-4o')
    expect(normaliseModel('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('claude-haiku-4-5')
  })

  it('keeps Workers AI ids whole', () => {
    expect(normaliseModel('@cf/meta/llama-3.1-8b-instruct')).toBe('@cf/meta/llama-3.1-8b-instruct')
  })
})

describe('pricingLookup', () => {
  const price = pricingLookup()

  it('finds a built-in model by its exact id', () => {
    expect(price('gpt-4o')).toEqual(DEFAULT_GEN_AI_PRICING['gpt-4o'])
    expect(price('@cf/openai/gpt-oss-120b')).toEqual(DEFAULT_GEN_AI_PRICING['@cf/openai/gpt-oss-120b'])
  })

  it('finds a version-dated id by its base model', () => {
    expect(price('claude-sonnet-4-5-20250929')).toEqual(DEFAULT_GEN_AI_PRICING['claude-sonnet-4-5'])
    expect(price('gpt-4o-mini-2024-07-18')).toEqual(DEFAULT_GEN_AI_PRICING['gpt-4o-mini'])
  })

  it('never guesses: a different model with a known prefix has no price', () => {
    expect(price('gpt-4o-audio-preview')).toBeUndefined()
    expect(price('model-a')).toBeUndefined()
    expect(price(undefined)).toBeUndefined()
  })

  it('the app’s table wins over the built-in one and adds models', () => {
    const own = pricingLookup({ 'gpt-4o': { input: 1, output: 2 }, 'model-a': { input: 3, output: 4 } })
    expect(own('gpt-4o')).toEqual({ input: 1, output: 2 })
    expect(own('gpt-4o-2024-08-06')).toEqual({ input: 1, output: 2 })
    expect(own('model-a')).toEqual({ input: 3, output: 4 })
  })

  it('ignores a malformed price', () => {
    const own = pricingLookup({ broken: { input: Number.NaN, output: 1 }, negative: { input: -1, output: 1 }, cache: { input: 1, output: 1, cacheRead: Number.NaN } })
    expect(own('broken')).toBeUndefined()
    expect(own('negative')).toBeUndefined()
    expect(own('cache')).toBeUndefined()
  })

  it('every built-in price is a finite, non-negative USD per 1M tokens', () => {
    for (const [id, p] of Object.entries(DEFAULT_GEN_AI_PRICING)) {
      expect(pricingLookup()(id), id).toBe(p) // a malformed one is ignored
      expect(p.cacheRead ?? 0, id).toBeLessThan(p.input)
      expect(normaliseModel(id), id).toBe(id) // keys are already in normal form
    }
  })
})

describe('costOf', () => {
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }

  it('prices each kind of token per million', () => {
    expect(costOf(price, splitTokens(1_000_000, 0)).usd).toBe(3)
    expect(costOf(price, splitTokens(1000, 2000)).usd).toBeCloseTo(0.003 + 0.03, 10)
    expect(costOf(price, splitTokens(2, 100, 20_000, 1000))).toEqual({ usd: expect.closeTo((2 * 3 + 100 * 15 + 20_000 * 0.3 + 1000 * 3.75) / 1e6, 12), unpriced: 0 })
  })

  it('never bills cached tokens at a price it doesn’t have', () => {
    const plain = { input: 3, output: 15 }
    expect(costOf(plain, splitTokens(1000, 100, 800, 0))).toEqual({ usd: expect.closeTo((200 * 3 + 100 * 15) / 1e6, 12), unpriced: 800 })
    expect(costOf({ ...plain, cacheRead: 0.3 }, splitTokens(0, 0, 100, 50))).toEqual({ usd: expect.closeTo(30 / 1e6, 12), unpriced: 50 })
    expect(costOf(plain, splitTokens(800, 0, 800, 0))).toEqual({ usd: null, unpriced: 800 })
    expect(costOf(plain, splitTokens(0, 0))).toEqual({ usd: 0, unpriced: 0 })
  })
})
