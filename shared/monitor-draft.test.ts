import { describe, expect, it } from 'vitest'
import { chartSpec, draftFromSearch, draftFromSpec, draftToSpec, muteBody, newSpec, parseThreshold, seriesSpec, specFrom, specOf, testSpec, thresholdText } from './monitor-draft.ts'
import { DEFAULT_INTERVAL_MS, DEFAULT_WINDOW_MS, monitorSpecSchema, type MonitorSpecInput } from './monitors.ts'
import { CliSyntaxError } from './query/cli-filters.ts'
import { stateToSearch } from './query/url.ts'

const MIN = 60_000
const saved = (input: Partial<MonitorSpecInput>) =>
  monitorSpecSchema.parse({ name: 'slow', signal: 'spans', agg: { fn: 'p95', field: 'duration_ns' }, op: 'gt', threshold: 5e8, windowMs: 15 * MIN, intervalMs: MIN, ...input })

describe('threshold units', () => {
  it('error rates are typed in percent and stored as a ratio', () => {
    expect(parseThreshold('2.5', { fn: 'error_ratio' })).toBeCloseTo(0.025)
    expect(thresholdText(0.012, { fn: 'error_ratio' })).toBe('1.2')
  })

  it('durations are typed in ms and stored in ns', () => {
    expect(parseThreshold('310', { fn: 'p95', field: 'duration_ns' })).toBe(310_000_000)
    expect(thresholdText(5e8, { fn: 'avg', field: 'duration_ns' })).toBe('500')
  })

  it('counts of a duration field and other values are as typed', () => {
    expect(parseThreshold('10', { fn: 'count_distinct', field: 'duration_ns' })).toBe(10)
    expect(parseThreshold('10', { fn: 'count' })).toBe(10)
    expect(thresholdText(42, { fn: 'sum', field: 'http_status' })).toBe('42')
  })

  it('blank is null and anything else not a number NaN', () => {
    expect(parseThreshold('  ', { fn: 'count' })).toBeNull()
    expect(parseThreshold('ten', { fn: 'count' })).toBeNaN()
    expect(thresholdText(null, { fn: 'count' })).toBe('')
  })
})

describe('draftFromSearch', () => {
  it('takes the Explorer query: signal, filters, search, agg and the first group', () => {
    const search = stateToSearch({ signal: 'spans', range: { last: '1h' }, filters: [{ field: 'service', op: 'eq', value: 'api' }], search: 'timeout', agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['http_route', 'host'] })
    expect(draftFromSearch(search)).toMatchObject({ signal: 'spans', filters: [{ field: 'service', op: 'eq', value: 'api' }], search: 'timeout', agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['http_route'], threshold: '' })
  })

  it('a bare link starts as an error rate over 1%, with the default window and interval', () => {
    const d = draftFromSearch('')
    expect(d).toMatchObject({ signal: 'logs', agg: { fn: 'error_ratio' }, op: 'gt', threshold: '1', windowMs: DEFAULT_WINDOW_MS, intervalMs: DEFAULT_INTERVAL_MS, enabled: true })
    expect(monitorSpecSchema.parse({ ...draftToSpec({ ...d, name: 'errors' }).spec }).threshold).toBeCloseTo(0.01)
  })
})

describe('draftToSpec', () => {
  it('round trips a saved monitor, thresholds in their units', () => {
    for (const m of [
      saved({ groupBy: 'http_route', recovery: 4e8, renotifyMs: 60 * MIN, search: 'checkout', filters: [{ field: 'service', op: 'eq', value: 'api' }] }),
      saved({ signal: 'logs', agg: { fn: 'error_ratio' }, threshold: 0.012, recovery: 0.005, op: 'gte' }),
      saved({ agg: { fn: 'count' }, threshold: 100, op: 'lt', enabled: false }),
    ]) {
      const d = draftFromSpec(m)
      const { spec, problem } = draftToSpec(d)
      expect(problem).toBeNull()
      expect(monitorSpecSchema.parse(spec)).toEqual(m)
      expect(draftFromSpec(monitorSpecSchema.parse(spec))).toEqual(d)
    }
  })

  it('names the threshold problem and sends neutral values', () => {
    const d = draftFromSpec(saved({}))
    expect(draftToSpec({ ...d, threshold: '' })).toMatchObject({ problem: 'no_threshold', spec: { threshold: 0 } })
    expect(draftToSpec({ ...d, threshold: 'x' }).problem).toBe('no_threshold')
    expect(draftToSpec({ ...d, recovery: 'x' })).toMatchObject({ problem: 'bad_recovery', spec: { recovery: null } })
  })

  it('trims the name and leaves out an empty search and group', () => {
    const { spec } = draftToSpec({ ...draftFromSpec(saved({})), name: '  slow  ', search: '', groupBy: [] })
    expect(spec.name).toBe('slow')
    expect(spec).not.toHaveProperty('search')
    expect(spec).not.toHaveProperty('groupBy')
  })
})

describe('chartSpec', () => {
  it('ignores what the chart does not depend on', () => {
    const d = draftFromSpec(saved({ groupBy: 'http_route' }))
    expect(chartSpec({ ...d, name: 'other', threshold: '1', recovery: '2', channelIds: ['c'] })).toEqual(chartSpec(d))
    expect(chartSpec(d)).toMatchObject({ groupBy: 'http_route', windowMs: 15 * MIN })
  })
})

describe('specOf', () => {
  it('is the spec part of a monitor, what PUT takes', () => {
    const m = saved({ groupBy: 'http_route' })
    expect(monitorSpecSchema.parse(specOf({ ...m, id: 'x', status: {} } as typeof m))).toEqual(m)
    expect(specOf({ ...m, id: 'x' } as typeof m)).not.toHaveProperty('id')
  })
})

describe('a spec from arguments', () => {
  it('fills in what is not stated', () => {
    expect(newSpec(['severity=ERROR'], { name: 'errors', threshold: '10' })).toEqual({
      name: 'errors', signal: 'logs', filters: [{ field: 'severity', op: 'eq', value: 'ERROR' }], agg: { fn: 'count' }, op: 'gt', threshold: 10, windowMs: DEFAULT_WINDOW_MS, intervalMs: DEFAULT_INTERVAL_MS,
    })
  })
  it('reads every argument into a spec the API takes', () => {
    const s = newSpec([], { name: 'slow', signal: 'spans', agg: 'p95:duration_ns', by: 'service', op: '>=', threshold: '5e8', recovery: '4e8', window: '1h', every: '1m', renotify: '4h', channel: ['c1'], disabled: true })
    expect(monitorSpecSchema.parse(s)).toMatchObject({ signal: 'spans', agg: { fn: 'p95', field: 'duration_ns' }, groupBy: 'service', op: 'gte', threshold: 5e8, recovery: 4e8, windowMs: 60 * MIN, intervalMs: MIN, renotifyMs: 240 * MIN, channelIds: ['c1'], enabled: false })
  })
  it('changes only what is stated of a saved monitor', () => {
    const m = specOf(saved({ filters: [{ field: 'service', op: 'eq', value: 'api' }], groupBy: 'service', renotifyMs: 60 * MIN, recovery: 1, enabled: false }))
    expect(specFrom([], {}, m)).toEqual(m)
    expect(specFrom(['env=prod'], { recovery: 'none', renotify: 'none', by: '', enabled: true }, m)).toEqual({ ...m, filters: [{ field: 'env', op: 'eq', value: 'prod' }], recovery: null, renotifyMs: null, groupBy: undefined, enabled: true })
  })
  it('refuses what is not offered', () => {
    for (const o of [{ op: 'eq' }, { threshold: 'x' }, { threshold: ' ' }, { recovery: 'x' }, { window: '7m' }, { every: '24h' }, { renotify: '1m' }, { signal: 'metrics' }, { agg: 'median' }]) expect(() => specFrom([], o), JSON.stringify(o)).toThrow(CliSyntaxError)
  })
  it('needs a name and threshold to be created, a threshold to be tested, neither for its series', () => {
    expect(() => newSpec([], { threshold: '1' })).toThrow(/--name/)
    expect(() => newSpec([], { name: 'x' })).toThrow(/--threshold/)
    expect(() => testSpec([], {})).toThrow(/--threshold/)
    expect(testSpec([], {}, { threshold: 3 }).threshold).toBe(3)
    expect(seriesSpec([], {}).threshold).toBe(0)
    expect(seriesSpec([], {}, { threshold: 3 }).threshold).toBe(3)
  })
})

it('a mute is for a duration, or until unmuted', () => {
  expect(muteBody(undefined)).toEqual({})
  expect(muteBody('2h')).toEqual({ forMs: 120 * MIN })
  for (const d of ['', '0m', 'soon']) expect(() => muteBody(d), d).toThrow(CliSyntaxError)
})
