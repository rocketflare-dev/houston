import { expect, it } from 'vitest'
import { cacheShare, costText, inputTokens, LLM_SORTS, sortUsage, type LlmStats } from './llm-usage.ts'

const stats = (o: Partial<LlmStats> = {}): LlmStats => ({
  calls: 10, errors: 0, truncated: 0, noUsage: 0, traces: 5, totalNs: 1e9, p50Ns: 1e6, p95Ns: 2e6, maxNs: 3e6,
  tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }, cost: 0.5, unpriced: { calls: 0, tokens: 0 }, slowest: null, ...o,
})

it('a cost without a price is never an amount, and one with some missing is a floor', () => {
  expect(costText(stats())).toBe('$0.50')
  expect(costText(stats({ unpriced: { calls: 0, tokens: 5 } }))).toBe('≥$0.50')
  expect(costText(stats({ cost: null, unpriced: { calls: 2, tokens: 5 } }))).toBe('unpriced')
  expect(costText(stats({ cost: null }), '-')).toBe('-')
})

it('input is every input token, and the cache’s share is of all of it', () => {
  const t = { input: 10, output: 99, cacheRead: 70, cacheWrite: 20 }
  expect(inputTokens(t)).toBe(100)
  expect(cacheShare(t)).toBe(0.7)
  expect(cacheShare({ input: 0, output: 5, cacheRead: 0, cacheWrite: 0 })).toBeNull()
})

it('sorts largest first or the other way round, without a cost last either way', () => {
  const list = [stats({ cost: null, calls: 9 }), stats({ cost: 1, calls: 1 }), stats({ cost: 2, calls: 5 })]
  expect(sortUsage(list, 'cost').map((s) => s.cost)).toEqual([2, 1, null])
  expect(sortUsage(list, 'cost', true).map((s) => s.cost)).toEqual([1, 2, null])
  expect(sortUsage(list, 'calls').map((s) => s.calls)).toEqual([9, 5, 1])
  // equal ones by total time
  expect(sortUsage([stats({ totalNs: 1 }), stats({ totalNs: 2 })], 'cost', true).map((s) => s.totalNs)).toEqual([2, 1])
  for (const by of LLM_SORTS) expect(sortUsage(list, by)).toHaveLength(3)
})
