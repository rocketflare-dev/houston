import { describe, expect, it } from 'vitest'
import { formatAgo, formatBytes, formatCount, formatDuration, formatPercent, formatTime, formatUsd, fromLocalInput, toLocalInput, toMs } from './format.ts'

describe('format', () => {
  it('durations pick a readable unit', () => {
    expect(formatDuration(850)).toBe('850 ns')
    expect(formatDuration(12_345)).toBe('12.3 µs')
    expect(formatDuration(45_200_000)).toBe('45.2 ms')
    expect(formatDuration(2_345_000_000)).toBe('2.35 s')
    expect(formatDuration(65e9)).toBe('1m 05s')
    expect(formatDuration(3_725e9)).toBe('1h 02m')
    expect(formatDuration(null)).toBe('–')
  })

  it('counts, percents and bytes', () => {
    expect(formatCount(999)).toBe('999')
    expect(formatCount(12_345)).toBe('12.3k')
    expect(formatCount(2_500_000)).toBe('2.5M')
    expect(formatCount(0.12345)).toBe('0.123')
    expect(formatPercent(0.0512)).toBe('5.12%')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB')
  })

  it('times: local wall clock, round trips through datetime-local', () => {
    const ms = new Date(2026, 10, 28, 9, 5, 7, 42).getTime()
    expect(formatTime(ms)).toBe('09:05:07.042')
    expect(formatTime(ms, { date: true, millis: false })).toBe('2026-11-28 09:05:07')
    expect(fromLocalInput(toLocalInput(ms))).toBe(ms - 42)
    expect(fromLocalInput('2026-11-28T09:05')).toBe(new Date(2026, 10, 28, 9, 5).getTime())
    expect(fromLocalInput('nope')).toBeNaN()
    expect(toMs('2026-11-28T10:00:01.123Z')).toBe(Date.UTC(2026, 10, 28, 10, 0, 1, 123))
  })
})

describe('formatAgo', () => {
  it('reads the past and the future in the largest whole unit', () => {
    const now = 1_000_000_000_000
    expect(formatAgo(now - 1000, now)).toBe('just now')
    expect(formatAgo(now - 42_000, now)).toBe('42s ago')
    expect(formatAgo(now - 5 * 60_000 - 10, now)).toBe('5m ago')
    expect(formatAgo(now - 3 * 3_600_000, now)).toBe('3h ago')
    expect(formatAgo(now - 2 * 86_400_000, now)).toBe('2d ago')
    expect(formatAgo(now + 40_000, now)).toBe('in 40s')
  })
})

describe('formatUsd', () => {
  it('keeps small amounts apart from nothing', () => {
    const cases: [number | null, string][] = [[0, '$0'], [1e-9, '<$0.000001'], [0.0000027, '$0.0000027'], [0.0011, '$0.0011'], [0.0123, '$0.012'], [0.256, '$0.26'], [12.3, '$12.30'], [999, '$999.00'], [1234.5, '$1,235'], [1234567, '$1,234,567'], [null, '–'], [NaN, '–']]
    for (const [n, text] of cases) expect(formatUsd(n), String(n)).toBe(text)
  })
})
