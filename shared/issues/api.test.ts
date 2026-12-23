import { describe, expect, it } from 'vitest'
import { HOUR_MS, issueSeries } from './api.ts'

describe('issueSeries', () => {
  const to = Date.parse('2026-12-01T10:30:00Z')
  it.each([[1, 1], [24, 1], [7 * 24, 6], [30 * 24, 24]])('covers %i h in steps of %i h', (hours, step) => {
    const from = to - hours * HOUR_MS
    const s = issueSeries(from, to)
    expect(s.stepMs).toBe(step * HOUR_MS)
    expect(s.from % HOUR_MS).toBe(0)
    expect(s.from).toBeLessThanOrEqual(from)
    // the last hour of the window has a point, and no point starts after it
    expect(Math.floor((to - (to % HOUR_MS) - s.from) / s.stepMs)).toBe(s.points - 1)
    expect(s.points).toBeLessThanOrEqual(50)
  })
})
