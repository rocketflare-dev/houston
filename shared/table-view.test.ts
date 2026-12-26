import { describe, expect, it } from 'vitest'
import { DB_MAX_RANGE_MS } from './db-insights.ts'
import { LLM_MAX_RANGE_MS } from './llm-usage.ts'
import { capRange, matchesWords, nextSort, parseSort, sortParam, withParams } from './table-view.ts'

describe('a sort in the URL', () => {
  const all = ['total', 'p95'] as const
  it('reads back what it writes, the default left out', () => {
    for (const v of [{ sort: 'total', reverse: true }, { sort: 'p95', reverse: false }, { sort: 'p95', reverse: true }] as const) expect(parseSort(sortParam(v, 'total'), all, 'total')).toEqual(v)
    expect(sortParam({ sort: 'total', reverse: false }, 'total')).toBe('')
  })
  it('gives the default for what it doesn’t know', () => {
    for (const p of [null, '', '-', '-odd', 'odd']) expect(parseSort(p, all, 'total')).toEqual({ sort: 'total', reverse: false })
  })
  it('a header sorts by its column, and again the other way round', () => {
    const v = { sort: 'total', reverse: false }
    expect(nextSort(v, 'p95')).toEqual({ sort: 'p95', reverse: false })
    expect(nextSort(v, 'total')).toEqual({ sort: 'total', reverse: true })
    expect(nextSort({ ...v, reverse: true }, 'total')).toEqual({ sort: 'total', reverse: false })
  })
})

it('sets, removes and keeps parameters', () => {
  expect(withParams('?project=shop&q=x&last=1h', { q: '', sort: '-p95' })).toBe('project=shop&last=1h&sort=-p95')
})

it('matches every word, in any case', () => {
  expect(matchesWords('GET /Orders', '')).toBe(true)
  expect(matchesWords('GET /Orders', ' orders  get ')).toBe(true)
  expect(matchesWords('GET /Orders', 'orders post')).toBe(false)
})

it('cuts a range longer than the APIs take to its last 7 days', () => {
  expect(capRange({ last: '7d' })).toEqual({ range: { last: '7d' }, cut: false })
  expect(capRange({ last: '30d' })).toEqual({ range: { last: '7d' }, cut: true })
  const to = 1764324000000
  for (const max of [DB_MAX_RANGE_MS, LLM_MAX_RANGE_MS]) {
    expect(capRange({ from: to - max, to }).cut).toBe(false)
    expect(capRange({ from: to - max - 1, to })).toEqual({ range: { from: to - max, to }, cut: true })
  }
})
