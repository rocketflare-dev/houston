import { describe, expect, it } from 'vitest'
import { batches, jsonBytes, MAX_BATCH_BYTES } from './batch.ts'

describe('batches', () => {
  it('keeps every batch within the byte limit, in order', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ i, s: 'é'.repeat(i % 7) }))
    const max = 200
    const { batches: out, tooBig, bytes } = batches(rows, max)
    expect(tooBig).toBe(0)
    expect(out.flat()).toEqual(rows)
    for (const b of out) expect(jsonBytes(b)).toBeLessThanOrEqual(max)
    expect(bytes).toBe(out.reduce((n, b) => n + jsonBytes(b), 0))
    // full: adding the next row would have gone over
    for (let i = 0; i < out.length - 1; i++) expect(jsonBytes([...out[i], out[i + 1][0]])).toBeGreaterThan(max)
  })

  it('drops rows too big to send on their own', () => {
    const { batches: out, tooBig } = batches([{ a: 1 }, { a: 'x'.repeat(500) }, { a: 2 }], 100)
    expect(tooBig).toBe(1)
    expect(out).toEqual([[{ a: 1 }, { a: 2 }]])
  })

  it('splits a large request under the 5 MB send limit', () => {
    const rows = Array.from({ length: 12_000 }, (_, i) => ({ i, body: 'x'.repeat(1000) }))
    const { batches: out } = batches(rows)
    expect(out.length).toBeGreaterThan(2)
    for (const b of out) expect(jsonBytes(b)).toBeLessThanOrEqual(MAX_BATCH_BYTES)
  })

  it('sends nothing for no rows', () => {
    expect(batches([])).toEqual({ batches: [], tooBig: 0, bytes: 0 })
  })
})
