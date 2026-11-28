import { describe, expect, it } from 'vitest'
import { backoffMs, fingerprint, hold, prepend, RateMeter, type Keyed } from './tail.ts'

const keyed = (...ks: number[]): Keyed[] => ks.map((k) => ({ k, row: { k } }))
const ks = (l: Keyed[]) => l.map((x) => x.k)

describe('backoffMs', () => {
  it('doubles from 1 s to a 30 s ceiling, jittered down to half', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffMs(n, () => 1))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000])
    expect(backoffMs(3, () => 0)).toBe(2000)
  })
})

describe('RateMeter', () => {
  it('averages over the window and forgets what is older', () => {
    const m = new RateMeter(10)
    m.add(50, 0)
    m.add(50, 5_500)
    expect(m.rate(9_999)).toBe(10)
    expect(m.rate(10_000)).toBe(5)
    expect(m.rate(20_000)).toBe(0)
  })
})

describe('prepend', () => {
  it('newest on top, capped', () => {
    expect(ks(prepend(keyed(3, 2, 1), keyed(4, 5), 4))).toEqual([5, 4, 3, 2])
    expect(ks(prepend(keyed(1), keyed(2, 3, 4, 5, 6), 3))).toEqual([6, 5, 4])
    const same = keyed(1)
    expect(prepend(same, [])).toBe(same)
  })
})

describe('hold', () => {
  it('queues oldest first and drops the oldest past the cap', () => {
    const q = keyed(1, 2)
    expect(hold(q, keyed(3, 4, 5), 4)).toBe(1)
    expect(ks(q)).toEqual([2, 3, 4, 5])
    expect(hold(q, [], 4)).toBe(0)
  })
})

describe('fingerprint', () => {
  it('tells rows apart by time, ids and text, and matches copies', () => {
    const a = { ts: '2026-11-28T12:00:00.000Z', service: 'api', body: 'x', attributes: { a: 1 } }
    expect(fingerprint(a)).toBe(fingerprint({ ...a, attributes: { a: 1 } }))
    expect(fingerprint(a)).not.toBe(fingerprint({ ...a, body: 'y' }))
    expect(fingerprint({ ts: 't', name: 'GET', span_id: '1' })).not.toBe(fingerprint({ ts: 't', name: 'GET', span_id: '2' }))
  })
})
