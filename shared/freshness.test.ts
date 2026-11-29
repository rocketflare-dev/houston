import { describe, expect, it } from 'vitest'
import { inBand, lagBand, SEARCH_LAG_MS } from './freshness.ts'
import { EVAL_LAG_MS } from './monitors.ts'

const MIN = 60_000
const NOW = 1_700_000_000_000

describe('lag band', () => {
  it('covers the last lag of a window ending now', () => {
    expect(lagBand(NOW - 15 * MIN, NOW, NOW)).toEqual({ from: NOW - SEARCH_LAG_MS, to: NOW })
  })

  it('is clipped to the window', () => {
    // a window shorter than the lag
    expect(lagBand(NOW - 30_000, NOW, NOW)).toEqual({ from: NOW - 30_000, to: NOW })
    // a window ending inside the lag
    expect(lagBand(NOW - 60 * MIN, NOW - 30_000, NOW)).toEqual({ from: NOW - SEARCH_LAG_MS, to: NOW - 30_000 })
    // a window reaching into the future stops at now
    expect(lagBand(NOW - 60 * MIN, NOW + 60 * MIN, NOW)).toEqual({ from: NOW - SEARCH_LAG_MS, to: NOW })
  })

  it('is absent for a window that ended before the lag, or starts after now', () => {
    expect(lagBand(NOW - 60 * MIN, NOW - SEARCH_LAG_MS, NOW)).toBeNull()
    expect(lagBand(NOW - 60 * MIN, NOW - 10 * MIN, NOW)).toBeNull()
    expect(lagBand(NOW + MIN, NOW + 2 * MIN, NOW)).toBeNull()
  })

  it('marks the buckets that overlap it', () => {
    const band = lagBand(NOW - 15 * MIN, NOW, NOW)
    expect(inBand(NOW - 3 * MIN, MIN, band)).toBe(false)
    expect(inBand(NOW - 2.5 * MIN, MIN, band)).toBe(true)
    expect(inBand(NOW - MIN, MIN, band)).toBe(true)
    expect(inBand(NOW - MIN, MIN, null)).toBe(false)
  })

  it('monitors wait longer than search shades', () => {
    expect(EVAL_LAG_MS).toBeGreaterThan(SEARCH_LAG_MS)
  })
})
