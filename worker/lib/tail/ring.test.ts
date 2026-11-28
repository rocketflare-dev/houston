import { describe, expect, it } from 'vitest'
import { Ring, rowJson } from './ring'

const limits = { maxAgeMs: 60_000, maxRows: 5, maxBytes: 10_000, maxRowBytes: 1000 }
const row = (i: number, extra = '') => ({ project_id: 'p1', ts: '2026-11-28T12:00:00.000Z', body: `r${i}${extra}` })
const bodies = (r: Ring, now: number) => r.entries(now).map((e) => e.row.body)

describe('Ring', () => {
  it('keeps rows oldest first, as JSON without project_id', () => {
    const r = new Ring(limits)
    const added = r.push([row(1), row(2)], 0)
    expect(added.map((e) => JSON.parse(e.json))).toEqual([
      { ts: '2026-11-28T12:00:00.000Z', body: 'r1' },
      { ts: '2026-11-28T12:00:00.000Z', body: 'r2' },
    ])
    expect(bodies(r, 0)).toEqual(['r1', 'r2'])
    expect(r.dirty).toBe(true)
  })

  it('drops rows older than the max age', () => {
    const r = new Ring(limits)
    r.push([row(1)], 0)
    r.push([row(2)], 30_000)
    expect(bodies(r, 60_000)).toEqual(['r1', 'r2'])
    expect(bodies(r, 60_001)).toEqual(['r2'])
    expect(bodies(r, 200_000)).toEqual([])
    expect(r.bytes).toBe(0)
  })

  it('caps the count and the bytes, dropping the oldest', () => {
    const r = new Ring(limits)
    r.push([1, 2, 3, 4, 5, 6, 7].map((i) => row(i)), 0)
    expect(bodies(r, 0)).toEqual(['r3', 'r4', 'r5', 'r6', 'r7'])
    const big = new Ring({ ...limits, maxBytes: 250 })
    big.push([1, 2, 3].map((i) => row(i, 'x'.repeat(60))), 0)
    expect(big.size).toBe(2)
    expect(big.bytes).toBeLessThanOrEqual(250)
  })

  it('skips a row bigger than the row cap', () => {
    const r = new Ring(limits)
    expect(r.push([row(1, 'x'.repeat(2000)), row(2)], 0)).toHaveLength(1)
    expect(bodies(r, 0)).toEqual(['r2'])
  })

  it('stays correct across compaction', () => {
    const r = new Ring({ ...limits, maxRows: 10 })
    for (let i = 0; i < 5000; i++) r.push([row(i)], 0)
    expect(bodies(r, 0)).toEqual(Array.from({ length: 10 }, (_, i) => `r${4990 + i}`))
  })

  it('snapshots in chunks and restores', () => {
    const r = new Ring({ ...limits, maxRows: 100 })
    r.push(Array.from({ length: 20 }, (_, i) => row(i)), 1000)
    const chunks = r.snapshot(1000, 200)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((c) => c.reduce((n, [, j]) => n + j.length, 0) <= 200 || c.length === 1)).toBe(true)
    const back = new Ring({ ...limits, maxRows: 100 })
    back.restore(chunks, 1000)
    expect(bodies(back, 1000)).toEqual(bodies(r, 1000))
    // restored rows keep their arrival time, so they age out on schedule
    expect(back.entries(1000 + 60_001)).toEqual([])
  })

  it('restore skips JSON it cannot parse', () => {
    const r = new Ring(limits)
    r.restore([[[0, '{"body":"ok"}'], [0, '{nope']]], 0)
    expect(bodies(r, 0)).toEqual(['ok'])
  })

  it('rowJson leaves project_id out', () => {
    expect(rowJson({ project_id: 'p', a: 1 })).toBe('{"a":1}')
  })
})
