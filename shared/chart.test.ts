import { describe, expect, it } from 'vitest'
import { hourBars, niceTicks, NONE_KEY, OTHER_KEY, seriesMax, sparkBars, stackTotals, timeTicks, toBuckets, zoomRange } from './chart.ts'

const T0 = Date.UTC(2026, 10, 28, 10, 0)
const iso = (ms: number) => new Date(ms).toISOString().replace('Z', '000Z')

describe('toBuckets', () => {
  it('fills every bucket of the window, one series per value, in the given order', () => {
    const rows = [
      { bucket: iso(T0), severity: 'INFO', value: 5 },
      { bucket: iso(T0 + 120_000), severity: 'ERROR', value: 2 },
      { bucket: iso(T0 + 120_000), severity: 'INFO', value: 1 },
    ]
    const b = toBuckets(rows, { from: T0 + 10_000, to: T0 + 300_000, bucketSeconds: 60, field: 'severity', order: ['ERROR', 'INFO'] })
    expect(b.starts).toEqual([0, 1, 2, 3, 4].map((i) => T0 + i * 60_000))
    expect(b.series.map((s) => [s.key, s.values])).toEqual([
      ['ERROR', [0, 0, 2, 0, 0]],
      ['INFO', [5, 0, 1, 0, 0]],
    ])
    expect(stackTotals(b)).toEqual([5, 0, 3, 0, 0])
    expect(seriesMax(b)).toBe(5)
  })

  it('top-N rows: other and absent values become their own series, last', () => {
    const rows = [
      { bucket: iso(T0), route: null, other: true, value: 7 },
      { bucket: iso(T0), route: null, other: false, value: 1 },
      { bucket: iso(T0), route: '/a', other: false, value: 3 },
      { bucket: iso(T0), route: '/b', other: false, value: 9 },
    ]
    const b = toBuckets(rows, { from: T0, to: T0 + 60_000, bucketSeconds: 60, field: 'route' })
    expect(b.series.map((s) => s.key)).toEqual(['/b', '/a', NONE_KEY, OTHER_KEY])
    expect(b.series.map((s) => s.label)).toEqual(['/b', '/a', '(none)', 'other'])
  })

  it('without a field: one value series; rows outside the window are ignored', () => {
    const b = toBuckets([{ bucket: iso(T0), value: 4 }, { bucket: iso(T0 + 3600_000), value: 9 }], { from: T0, to: T0 + 120_000, bucketSeconds: 60 })
    expect(b.series).toHaveLength(1)
    expect(b.series[0].values).toEqual([4, 0])
  })

  it('gaps: empty buckets are NaN, and totals and maxima skip them', () => {
    const b = toBuckets([{ bucket: iso(T0), value: 4 }], { from: T0, to: T0 + 120_000, bucketSeconds: 60, gaps: true })
    expect(b.series[0].values).toEqual([4, NaN])
    expect(stackTotals(b)).toEqual([4, 0])
    expect(seriesMax(b)).toBe(4)
  })
})

describe('axes', () => {
  it('nice ticks are round steps from zero that cover the max', () => {
    expect(niceTicks(87)).toEqual([0, 50, 100])
    expect(niceTicks(170)).toEqual([0, 50, 100, 150, 200])
    expect(niceTicks(4)).toEqual([0, 1, 2, 3, 4])
    expect(niceTicks(0)).toEqual([0, 1])
    expect(niceTicks(0.37).at(-1)).toBeGreaterThanOrEqual(0.37)
  })

  it('time ticks: a round step, aligned in local time', () => {
    const { step, ticks } = timeTicks(T0 + 1, T0 + 3600_000, 6)
    expect(step).toBe(600_000)
    expect(ticks[0]).toBe(T0 + 600_000)
    expect(ticks.every((t) => t % step === 0)).toBe(true)
    // UTC+05:30: hour ticks land on local hours
    const ist = 5.5 * 3600_000
    const h = timeTicks(T0, T0 + 6 * 3600_000, 6, ist)
    expect(h.step).toBe(3600_000)
    expect(h.ticks.every((t) => (t + ist) % 3600_000 === 0)).toBe(true)
  })

  it('zoom: a drag becomes a whole-second range, a click does nothing', () => {
    expect(zoomRange(100, 300, 1000, T0, T0 + 1000_000)).toEqual({ from: T0 + 100_000, to: T0 + 300_000 })
    expect(zoomRange(300, 100, 1000, T0, T0 + 1000_000)).toEqual({ from: T0 + 100_000, to: T0 + 300_000 })
    expect(zoomRange(-50, 2000, 1000, T0, T0 + 1000_000)).toEqual({ from: T0, to: T0 + 1000_000 })
    expect(zoomRange(10, 12, 1000, T0, T0 + 1000_000)).toBeNull()
    expect(zoomRange(10, 20, 1000, T0, T0 + 1000)).toEqual({ from: T0, to: T0 + 1000 })
  })
})

describe('sparkBars', () => {
  it('scales to the tallest, skips empty values and keeps tiny ones visible', () => {
    const b = sparkBars([1000, 0, 1], 30, 20)
    expect(b).toHaveLength(2)
    expect(b[0]).toMatchObject({ y: 0, h: 20 })
    expect(b[1]).toMatchObject({ y: 19, h: 1 })
  })
  it('stays in the box, ending at its right edge', () => {
    for (const n of [1, 3, 49, 200]) {
      const b = sparkBars(new Array<number>(n).fill(1), 96, 16)
      expect(b[0].x).toBeGreaterThanOrEqual(0)
      expect(b.at(-1)!.x + b.at(-1)!.w).toBeLessThanOrEqual(97)
    }
    expect(sparkBars([0, 0], 96, 16)).toEqual([])
  })
})

describe('hourBars', () => {
  it('scales to the busiest hour, with the failed ones a part of the bar', () => {
    expect(hourBars([{ requests: 100, errors: 50 }, { requests: 50, errors: 0 }, { requests: 0, errors: 0 }], 60)).toEqual([{ total: 60, failed: 30 }, { total: 30, failed: 0 }, { total: 0, failed: 0 }])
  })

  it('shows any request and any failure, never more failed than there are', () => {
    const [, one, bad] = hourBars([{ requests: 1e6, errors: 0 }, { requests: 1, errors: 0 }, { requests: 1, errors: 1 }], 60)
    expect(one).toEqual({ total: 1, failed: 0 })
    expect(bad.failed).toBeGreaterThan(one.total)
    expect(bad.total).toBe(bad.failed)
  })
})
