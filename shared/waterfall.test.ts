import { describe, expect, it } from 'vitest'
import { barBox, layoutWaterfall, selfGaps, visibleRows } from './waterfall.ts'

const T0 = Date.UTC(2026, 10, 28, 10, 0)
const at = (ms: number) => new Date(T0 + ms).toISOString()
const span = (id: string, parent: string | null, start: number, durMs: number, extra: Record<string, unknown> = {}) => ({ span_id: id, parent_span_id: parent, ts: at(start), duration_ns: durMs * 1e6, service: 'api', status: 'OK', ...extra })

describe('layoutWaterfall', () => {
  it('nests children under parents in start order on one axis', () => {
    const w = layoutWaterfall([span('c2', 'root', 30, 10), span('root', null, 0, 100), span('c1', 'root', 5, 20), span('g1', 'c1', 6, 4, { service: 'db' })])
    expect(w.rows.map((r) => [r.span.span_id, r.depth, r.offset, r.duration])).toEqual([
      ['root', 0, 0, 100],
      ['c1', 1, 5, 20],
      ['g1', 2, 6, 4],
      ['c2', 1, 30, 10],
    ])
    expect(w.total).toBe(100)
    expect(w.rows[0].children).toBe(2)
    expect(w.services.sort()).toEqual(['api', 'db'])
  })

  it('marks errors below a span, orphans become roots, cycles and duplicates terminate', () => {
    const w = layoutWaterfall([
      span('root', null, 0, 50),
      span('a', 'root', 1, 10),
      span('b', 'a', 2, 5, { status: 'ERROR' }),
      span('lost', 'missing-parent', 20, 5),
      span('x', 'y', 30, 1),
      span('y', 'x', 31, 1),
      span('a', 'root', 99, 99),
    ])
    const by = Object.fromEntries(w.rows.map((r) => [r.span.span_id, r]))
    expect(w.rows).toHaveLength(6)
    expect(by.root.errorBelow).toBe(true)
    expect(by.a.errorBelow).toBe(true)
    expect(by.b.errorBelow).toBe(false)
    expect(by.lost).toMatchObject({ depth: 0, orphan: true })
    expect(by.a.duration).toBe(10)
    expect(w.errors).toBe(1)
  })

  it('collapsing a span hides everything under it', () => {
    const w = layoutWaterfall([span('r', null, 0, 10), span('a', 'r', 1, 5), span('b', 'a', 2, 1), span('c', 'r', 6, 2)])
    expect(visibleRows(w.rows, new Set(['a'])).map((r) => r.span.span_id)).toEqual(['r', 'a', 'c'])
    expect(visibleRows(w.rows, new Set(['r'])).map((r) => r.span.span_id)).toEqual(['r'])
    expect(visibleRows(w.rows, new Set()).length).toBe(4)
  })

  it('bars stay on the axis and never vanish', () => {
    expect(barBox({ offset: 25, duration: 50 }, 100)).toEqual({ left: 25, width: 50 })
    expect(barBox({ offset: 100, duration: 0 }, 100).width).toBeGreaterThan(0)
    const b = barBox({ offset: 100, duration: 0 }, 100)
    expect(b.left + b.width).toBeLessThanOrEqual(100)
    expect(barBox({ offset: 0, duration: 0 }, 0)).toEqual({ left: 0, width: 100 })
  })
})

describe('selfGaps', () => {
  it('is the parent time no child covers, children clipped and overlaps merged', () => {
    expect(selfGaps([0, 100], [[10, 30], [20, 40], [90, 120], [-5, 2]])).toEqual([[2, 10], [40, 90]])
    expect(selfGaps([0, 10], [])).toEqual([[0, 10]])
    expect(selfGaps([0, 10], [[0, 10]])).toEqual([])
  })

  it('layoutWaterfall puts them on rows with children', () => {
    const w = layoutWaterfall([span('root', null, 0, 100), span('c', 'root', 10, 20)])
    expect(w.rows[0].gaps).toEqual([{ offset: 0, duration: 10 }, { offset: 30, duration: 70 }])
    expect(w.rows[1].gaps).toEqual([])
  })
})
