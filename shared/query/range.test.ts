import { describe, expect, it } from 'vitest'
import { DEFAULT_RANGE, parseServicesWindow, parseStoredRange, pickRange, rangeFromSearch, rangeHint, sameRange, snappedStepMs, snapWindow, servicesWindow, storeRange, validRange, windowStepMs, withRange } from './range.ts'

const ABS = { from: 1_700_000_000_000, to: 1_700_003_600_000 }

describe('URL ⇄ range', () => {
  it('reads a relative or absolute range, absolute first', () => {
    expect(rangeFromSearch('last=6h')).toEqual({ last: '6h' })
    expect(rangeFromSearch(`?from=${ABS.from}&to=${ABS.to}&last=1h`)).toEqual(ABS)
  })

  it('a missing or unparseable range is null, not a default', () => {
    expect(rangeFromSearch('project=demo')).toBeNull()
    expect(rangeFromSearch('last=99y')).toBeNull()
    expect(rangeFromSearch('last=0m')).toBeNull()
    expect(rangeFromSearch('last=31d')).toBeNull()
    expect(rangeFromSearch('from=2000&to=1000')).toBeNull()
    expect(rangeFromSearch('from=1.5&to=3')).toBeNull()
    expect(rangeFromSearch('from=2000&to=1000&last=1h')).toEqual({ last: '1h' })
  })

  it('withRange sets the range and keeps the rest', () => {
    const s = withRange('?project=demo&last=15m&q=x', ABS)
    expect(new URLSearchParams(s).get('project')).toBe('demo')
    expect(new URLSearchParams(s).get('q')).toBe('x')
    expect(new URLSearchParams(s).has('last')).toBe(false)
    expect(rangeFromSearch(s)).toEqual(ABS)
    expect(rangeFromSearch(withRange(s, { last: '1h' }))).toEqual({ last: '1h' })
  })

  it('sameRange compares by kind and value', () => {
    expect(sameRange({ last: '1h' }, { last: '1h' })).toBe(true)
    expect(sameRange({ last: '1h' }, { last: '6h' })).toBe(false)
    expect(sameRange(ABS, { ...ABS })).toBe(true)
    expect(sameRange(ABS, { last: '1h' })).toBe(false)
  })
})

describe('precedence', () => {
  it('a range in the URL wins and is remembered when it differs', () => {
    expect(pickRange({ last: '1h' }, { last: '6h' })).toEqual({ range: { last: '1h' }, remember: { last: '1h' }, fill: false })
    expect(pickRange({ last: '6h' }, { last: '6h' })).toEqual({ range: { last: '6h' }, remember: null, fill: false })
  })

  it('a URL without one uses the remembered range and asks for it to be filled in', () => {
    expect(pickRange(null, ABS)).toEqual({ range: ABS, remember: null, fill: true })
  })
})

describe('the stored range', () => {
  it('round trips, absolute staying absolute and relative relative', () => {
    expect(parseStoredRange(storeRange(ABS))).toEqual(ABS)
    expect(parseStoredRange(storeRange({ last: '6h' }))).toEqual({ last: '6h' })
  })

  it('missing, broken, old or out-of-bounds values fall back to the default', () => {
    for (const raw of [null, '', 'not json', 'null', '"6h"', '{"last":"6h"}', '{"v":2,"range":{"last":"6h"}}', '{"v":1,"range":{"last":"99y"}}', '{"v":1,"range":{"from":5,"to":1}}', '{"v":1,"range":{"from":0,"to":9999999999999}}', '{"v":1}'])
      expect(parseStoredRange(raw)).toEqual(DEFAULT_RANGE)
  })

  it('validRange drops extra keys', () => {
    expect(validRange({ last: '1h', extra: 1 })).toEqual({ last: '1h' })
    expect(validRange([])).toBeNull()
  })
})

describe('Services window', () => {
  it('follows a relative range, capped at 7d; an absolute one has none', () => {
    expect(servicesWindow({ last: '6h' })).toBe('6h')
    expect(servicesWindow({ last: '30d' })).toBe('7d')
    expect(servicesWindow(ABS)).toBeNull()
  })

  it('parses ?window= up to 7d', () => {
    expect(parseServicesWindow('3h')).toBe('3h')
    expect(parseServicesWindow('8d')).toBeNull()
    expect(parseServicesWindow('x')).toBeNull()
    expect(parseServicesWindow(null)).toBeNull()
  })
})

describe('rangeHint', () => {
  const NOW = Date.parse('2026-11-29T10:20:30.500Z')
  it('resolves a relative range at now, rounded out to its step', () => {
    expect(rangeHint({ last: '1h' }, NOW)).toEqual({ from: '2026-11-29T09:20:00.000Z', to: '2026-11-29T10:21:00.000Z' })
    expect(rangeHint({ last: '24h' }, NOW)).toEqual({ from: '2026-11-28T10:20:00.000Z', to: '2026-11-29T10:25:00.000Z' })
  })
  it('is the same all minute long', () => {
    expect(rangeHint({ last: '15m' }, NOW + 20_000)).toEqual(rangeHint({ last: '15m' }, NOW))
  })
  it('keeps an absolute range on the minute as is', () => {
    const from = Date.parse('2026-11-20T00:00:00Z')
    expect(rangeHint({ from, to: from + 3600_000 }, NOW)).toEqual({ from: '2026-11-20T00:00:00.000Z', to: '2026-11-20T01:00:00.000Z' })
    expect(snapWindow({ from: from + 1, to: from + 1 })).toEqual({ from, to: from + 60_000 })
  })
})

describe('snapWindow', () => {
  const H = 3600_000
  const at = Date.parse('2026-11-29T10:20:30.500Z')
  it('steps by the window length: ≤ 1 h by the minute, ≤ 24 h by 5 min, longer by the hour', () => {
    expect([H, H + 1, 24 * H, 24 * H + 1, 30 * 24 * H].map(windowStepMs)).toEqual([60_000, 300_000, 300_000, 3600_000, 3600_000])
  })
  it('still covers the range asked for, and lands on its step', () => {
    for (const len of [15 * 60_000, H, 6 * H, 24 * H, 7 * 24 * H]) {
      const w = { from: at - len, to: at }
      const s = snapWindow(w)
      const step = windowStepMs(len)
      expect(s.from).toBeLessThanOrEqual(w.from)
      expect(s.to).toBeGreaterThanOrEqual(w.to)
      expect([s.from % step, s.to % step]).toEqual([0, 0])
      expect(s.to - s.from).toBeLessThanOrEqual(len + 2 * step)
    }
  })
  it('a snapped window still names its step', () => {
    for (let len = 1000; len <= 30 * 24 * H; len = Math.ceil(len * 1.07) + 7_919) {
      const w = { from: at - len, to: at }
      expect(snappedStepMs(snapWindow(w)), String(len)).toBe(windowStepMs(len))
    }
  })
  it('a relative range gives one window all step long', () => {
    const step = 5 * 60_000
    const start = Math.floor(at / step) * step + 1
    const w = (now: number) => snapWindow({ from: now - 6 * H, to: now })
    expect(w(start + step - 2)).toEqual(w(start))
    expect(w(start + step)).not.toEqual(w(start))
  })
})
