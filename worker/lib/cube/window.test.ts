import { describe, expect, it } from 'vitest'
import { dateRange, relativeRange, requestWindow, withWindowRange, WindowError } from './window'

// Sunday 2026-11-29 09:30 UTC
const NOW = Date.UTC(2026, 10, 29, 9, 30)
const D = (s: string) => Date.parse(s)
const none = new URLSearchParams()

describe('relativeRange', () => {
  it('resolves fixed ranges in UTC, to exclusive', () => {
    expect(relativeRange('today', NOW)).toEqual({ from: D('2026-11-29T00:00:00Z'), to: D('2026-11-30T00:00:00Z') })
    expect(relativeRange('Yesterday', NOW)).toEqual({ from: D('2026-11-28T00:00:00Z'), to: D('2026-11-29T00:00:00Z') })
    expect(relativeRange('this week', NOW)).toEqual({ from: D('2026-11-23T00:00:00Z'), to: D('2026-11-30T00:00:00Z') })
    expect(relativeRange('last month', NOW)).toEqual({ from: D('2026-10-01T00:00:00Z'), to: D('2026-11-01T00:00:00Z') })
    expect(relativeRange('this quarter', NOW)).toEqual({ from: D('2026-10-01T00:00:00Z'), to: D('2027-01-01T00:00:00Z') })
  })

  it('counts today in last N days and weeks', () => {
    expect(relativeRange('last 7 days', NOW)).toEqual({ from: D('2026-11-23T00:00:00Z'), to: D('2026-11-30T00:00:00Z') })
    expect(relativeRange('last 1 day', NOW)).toEqual({ from: D('2026-11-29T00:00:00Z'), to: D('2026-11-30T00:00:00Z') })
    expect(relativeRange('last 2 weeks', NOW)).toEqual({ from: D('2026-11-16T00:00:00Z'), to: D('2026-11-30T00:00:00Z') })
  })

  it('is null for anything else', () => {
    expect(relativeRange('last 24 hours', NOW)).toBeNull()
    expect(relativeRange('soon', NOW)).toBeNull()
  })
})

describe('dateRange', () => {
  it('reads a pair: a date-only end covers its day, a timestamp end is that instant', () => {
    expect(dateRange(['2026-11-01', '2026-11-02'], NOW)).toEqual({ from: D('2026-11-01T00:00:00Z'), to: D('2026-11-03T00:00:00Z') })
    expect(dateRange(['2026-11-28T10:00:00Z', '2026-11-28T12:00:00Z'], NOW)).toEqual({ from: D('2026-11-28T10:00:00Z'), to: D('2026-11-28T12:00:00.001Z') })
  })

  it('reads a single date as its day, and a one-element array as its element', () => {
    expect(dateRange('2026-11-20', NOW)).toEqual({ from: D('2026-11-20T00:00:00Z'), to: D('2026-11-21T00:00:00Z') })
    expect(dateRange(['today'], NOW)).toEqual(relativeRange('today', NOW))
  })

  it('is null for what it can’t read', () => {
    expect(dateRange(['x', 'y'], NOW)).toBeNull()
    expect(dateRange(42 as unknown, NOW)).toBeNull()
  })
})

describe('requestWindow', () => {
  it('defaults to the last 24 h, rounded out to 5 minutes', () => {
    const now = NOW + 12_345
    expect(requestWindow([{ measures: ['Logs.count'] }], none, now)).toEqual({ from: NOW - 86400_000, to: NOW + 300_000 })
  })

  it('takes 30 days whatever the step adds; more is refused', () => {
    const w = requestWindow([{}], new URLSearchParams({ last: '30d' }), NOW + 12_345)
    expect(w.to - w.from).toBeGreaterThan(30 * 86400_000)
    expect(() => requestWindow([{ timeDimensions: [{ dimension: 'Logs.ts', dateRange: 'last 31 days' }] }], none, NOW)).toThrow(WindowError)
  })

  it('uses ?from&to or ?last when the queries state no range', () => {
    expect(requestWindow([{}], new URLSearchParams({ from: String(D('2026-11-28T00:00:00Z')), to: String(D('2026-11-28T06:00:00Z')) }), NOW)).toEqual({ from: D('2026-11-28T00:00:00Z'), to: D('2026-11-28T06:00:00Z') })
    expect(requestWindow([{}], new URLSearchParams({ last: '1h' }), NOW)).toEqual({ from: NOW - 3600_000, to: NOW })
  })

  it('takes the union of time dimensions, compare ranges and inDateRange filters on ts, through and/or', () => {
    const q = {
      timeDimensions: [{ dimension: 'Spans.ts', dateRange: 'today', compareDateRange: [['2026-11-20', '2026-11-20']] }],
      filters: [{ or: [{ member: 'Logs.ts', operator: 'inDateRange', values: ['2026-11-25T00:00:00Z', '2026-11-26T00:00:00Z'] }, { member: 'Logs.service', operator: 'equals', values: ['api'] }] }],
    }
    expect(requestWindow([q], none, NOW)).toEqual({ from: D('2026-11-20T00:00:00Z'), to: D('2026-11-30T00:00:00Z') })
  })

  it('spans every query of a batch', () => {
    const w = requestWindow([{ timeDimensions: [{ dimension: 'Logs.ts', dateRange: 'today' }] }, { timeDimensions: [{ dimension: 'Spans.ts', dateRange: 'yesterday' }] }], none, NOW)
    expect(w).toEqual({ from: D('2026-11-28T00:00:00Z'), to: D('2026-11-30T00:00:00Z') })
  })

  it('refuses more than 30 days', () => {
    const big = { timeDimensions: [{ dimension: 'Logs.ts', dateRange: 'last 3 months' }] }
    expect(() => requestWindow([big], none, NOW)).toThrow(WindowError)
    try {
      requestWindow([big], none, NOW)
    } catch (e) {
      expect((e as WindowError).code).toBe('window_too_large')
    }
    expect(() => requestWindow([{ timeDimensions: [{ dimension: 'Logs.ts', dateRange: 'last 30 days' }] }], none, NOW)).not.toThrow()
  })
})

describe('withWindowRange', () => {
  const w = { from: D('2026-11-29T08:00:00Z'), to: D('2026-11-29T11:00:00Z') }
  const series = { measures: ['Logs.count'], timeDimensions: [{ dimension: 'Logs.ts', granularity: 'hour' }] }

  it('gives a time series the window as its range, gap-filled, and round-trips to the same window', () => {
    const q = withWindowRange(series, w) as { timeDimensions: Record<string, unknown>[] }
    expect(q.timeDimensions[0]).toMatchObject({ dimension: 'Logs.ts', granularity: 'hour', fillMissingDates: true })
    expect(requestWindow([q], none, NOW)).toEqual(w)
  })

  it('keeps a fillMissingDates the query sets', () => {
    const q = withWindowRange({ ...series, timeDimensions: [{ ...series.timeDimensions[0], fillMissingDates: false }] }, w) as { timeDimensions: Record<string, unknown>[] }
    expect(q.timeDimensions[0].fillMissingDates).toBe(false)
  })

  it('leaves a query that states a range, or has no granularity, as it is', () => {
    const stated = { ...series, timeDimensions: [{ ...series.timeDimensions[0], dateRange: 'today' }] }
    expect(withWindowRange(stated, w)).toBe(stated)
    const filtered = { ...series, filters: [{ member: 'Logs.ts', operator: 'inDateRange', values: ['2026-11-29', '2026-11-29'] }] }
    expect(withWindowRange(filtered, w)).toBe(filtered)
    const total = { measures: ['Logs.count'], timeDimensions: [{ dimension: 'Logs.ts' }] }
    expect(withWindowRange(total, w)).toEqual(total)
    expect(withWindowRange({ measures: ['Logs.count'] }, w)).toEqual({ measures: ['Logs.count'] })
  })

  it('fills each part of a multi-query', () => {
    const q = withWindowRange({ queries: [series, { measures: ['Spans.count'] }] }, w) as { queries: { timeDimensions?: Record<string, unknown>[] }[] }
    expect(q.queries[0].timeDimensions?.[0].fillMissingDates).toBe(true)
    expect(q.queries[1]).toEqual({ measures: ['Spans.count'] })
  })
})
