import { describe, expect, it } from 'vitest'
import { assignSeries, SERIES_COUNT, severityTone, statusTone } from './colors.ts'

describe('assignSeries', () => {
  it('up to five keys never share a step, and the same set always gets the same steps', () => {
    const keys = ['api', 'web', 'worker', 'db', 'queue']
    const a = assignSeries(keys)
    expect(new Set(a.values()).size).toBe(SERIES_COUNT)
    expect([...a.values()].every((s) => s >= 1 && s <= SERIES_COUNT)).toBe(true)
    expect(assignSeries([...keys].reverse())).toEqual(a)
  })

  it('more keys than steps wrap onto the steps', () => {
    const a = assignSeries(Array.from({ length: 12 }, (_, i) => `svc-${i}`))
    expect(a.size).toBe(12)
    expect(new Set(a.values()).size).toBe(SERIES_COUNT)
  })
})

describe('tones', () => {
  it('severity and status map onto state colours, debug and ok are muted', () => {
    expect(['FATAL', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'UNSPECIFIED', undefined].map(severityTone)).toEqual(['error', 'error', 'warning', 'info', 'muted', 'muted', 'muted', 'muted'])
    expect([statusTone('ERROR'), statusTone('OK'), statusTone('UNSET')]).toEqual(['error', 'muted', 'muted'])
  })
})
