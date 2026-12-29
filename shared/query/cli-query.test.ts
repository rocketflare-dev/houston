import { describe, expect, it } from 'vitest'
import { CliSyntaxError } from './cli-filters.ts'
import { aggFrom, askBody, checked, eventArgs, findSaved, histogramFrom, limitOf, pickRows, rowsFrom, savedPatch, savedQuery, signalOf, stateFrom, traceErrorsBody, traceLogsWindow, traceParams, windowParams, withLimit, withWindow } from './cli-query.ts'
import type { RowsResponse } from './responses.ts'
import { ROOT_FILTER } from './url.ts'

const now = 1_800_000_000_000
const H = 3_600_000
const server = { field: 'http_status', op: 'gte', value: 500 }

describe('stateFrom', () => {
  it('splits filters from free words', () => {
    expect(stateFrom('spans', ['http_status>=500', 'time', 'out'], { since: '1h', by: 'service, env' }, { project: 'shop', agg: 'p95:duration_ns' })).toEqual({
      project: 'shop', signal: 'spans', range: { last: '1h' }, filters: [server], search: 'time out', agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['service', 'env'],
    })
  })
  it('takes a stated search over the free words', () => {
    expect(stateFrom('logs', ['a'], { search: 'b' }).search).toBe('b')
  })
  it('refuses unknown signals, fields and windows', () => {
    expect(signalOf(undefined)).toBe('logs')
    expect(() => signalOf('metrics')).toThrow(CliSyntaxError)
    expect(() => stateFrom('logs', ['nope=1'], {})).toThrow(CliSyntaxError)
    expect(() => stateFrom('logs', [], { since: 'soon' })).toThrow(CliSyntaxError)
  })
})

describe('the query of a command', () => {
  const st = (o = {}, agg?: string) => stateFrom('spans', [], o, { agg })
  it('rows: a limit, and root spans only of spans', () => {
    expect(rowsFrom(st(), {})).toMatchObject({ limit: 100, filters: [] })
    expect(rowsFrom(st(), { roots: true, limit: '5' })).toMatchObject({ limit: 5, filters: [ROOT_FILTER] })
    expect(rowsFrom(stateFrom('logs', [], {}), { roots: true }).filters).toEqual([])
  })
  it('limits are whole numbers from 1 to 1000', () => {
    expect(limitOf({}, 20)).toBe(20)
    for (const limit of ['0', '1001', '1.5', 'x']) expect(() => limitOf({ limit }, 20), limit).toThrow(CliSyntaxError)
  })
  it('histogram: stacked by status, by the first field asked for, or not at all', () => {
    expect(histogramFrom(st(), {}).groupBy).toEqual(['status'])
    expect(histogramFrom(st({ by: 'service,env' }), {})).toMatchObject({ groupBy: ['service'], agg: { fn: 'count' } })
    expect(histogramFrom(st({ by: 'service' }), { total: true }).groupBy).toBeUndefined()
    expect(histogramFrom(st({}, 'p95:duration_ns'), {}).groupBy).toBeUndefined()
  })
  it('one event: its name as a filter, whatever is in it', () => {
    const args = eventArgs('a, "b"', ['severity=ERROR'])
    expect(stateFrom('logs', args, {}).filters).toEqual([{ field: 'event_name', op: 'eq', value: 'a, "b"' }, { field: 'severity', op: 'eq', value: 'ERROR' }])
    expect(() => eventArgs('severity=ERROR', [])).toThrow(CliSyntaxError)
  })
  it('checked says what is wrong with an aggregate', () => {
    expect(() => checked(aggFrom(st({}, 'p95'), {}))).toThrow(/^Invalid query: agg\.field/)
  })
})

describe('windows', () => {
  it('get a default only when none is stated', () => {
    expect(withWindow({}, '24h')).toEqual({ since: '24h' })
    expect(withWindow({ from: '2h' }, '24h')).toEqual({ from: '2h' })
    expect(windowParams({ last: '1h' })).toEqual({ last: '1h' })
    expect(windowParams({ from: 1, to: 2 })).toEqual({ from: '1', to: '2' })
  })
})

describe('pickRows', () => {
  const r = { rows: [{ service: 'api', attributes: { 'user.id': 'u1' }, http_route: '/a' }], meta: { ms: 1, bytesScanned: 1, from: 0, to: 1 } } as RowsResponse
  const q = { signal: 'logs' as const, timeRange: { last: '1h' } }
  it('keeps the fields asked for, from columns and attributes, null when absent', () => {
    expect(pickRows(q, r, ['attr.user.id', 'attr.http.route', 'res.x'])).toEqual({ ...r, rows: [{ 'attr.user.id': 'u1', 'attr.http.route': '/a', 'res.x': null }] })
    expect(pickRows(q, r, [])).toEqual(r)
  })
  it('leaves an aggregate’s rows alone', () => {
    expect(pickRows({ ...q, agg: { fn: 'count' } }, r, ['service'])).toEqual(r)
  })
})

describe('traces', () => {
  it('a duration needs a time, and is in ms', () => {
    expect(traceParams({ ts: '5', dur: '1.5' })).toEqual({ ts: '5', dur: '1.5' })
    expect(() => traceParams({ dur: '5' })).toThrow(CliSyntaxError)
    expect(() => traceParams({ ts: '5', dur: '1s' })).toThrow(CliSyntaxError)
  })
  it('its logs are a minute either side of the spans', () => {
    const at = (ms: number, duration_ns?: number) => ({ ts: new Date(now + ms).toISOString(), duration_ns })
    expect(traceLogsWindow([at(100), at(0, 500.5e6)])).toEqual({ from: now - 60_000, to: now + 501 + 60_000 })
  })
  it('trace-errors: lower-case ids, the last hour unless stated', () => {
    expect(traceErrorsBody(['AB'], {}, now)).toEqual({ traceIds: ['ab'], from: now - H, to: now })
    expect(traceErrorsBody(['ab'], { from: '3h', to: '2h' }, now)).toEqual({ traceIds: ['ab'], from: now - 3 * H, to: now - 2 * H })
  })
})

describe('saved queries and ask', () => {
  it('saves rows, or an aggregate', () => {
    expect(savedQuery('spans', ['http_status>=500'], { since: '1h' })).toEqual({ signal: 'spans', timeRange: { last: '1h' }, filters: [server], limit: 100 })
    expect(savedQuery('logs', [], { agg: 'count', by: 'service', limit: '5' })).toMatchObject({ agg: { fn: 'count' }, groupBy: ['service'], limit: 5 })
    expect(() => savedQuery('logs', [], { agg: 'p95' })).toThrow(CliSyntaxError)
  })
  it('a patch changes the name, the query or both, not nothing', () => {
    expect(savedPatch([], { name: 'x' })).toEqual({ name: 'x' })
    expect(savedPatch([], { signal: 'logs' })).toHaveProperty('query.signal', 'logs')
    expect(() => savedPatch(['a=b'], {})).toThrow(CliSyntaxError)
  })
  it('finds one by id before name', () => {
    const list = [{ id: '1', name: 'B' }, { id: 'b', name: 'c' }]
    expect(findSaved(list, 'b')).toBe(list[1])
    expect(findSaved(list, 'C')).toBe(list[1])
    expect(findSaved(list, 'd')).toBeUndefined()
  })
  it('keeps its own limit unless one is stated', () => {
    const q = { signal: 'logs' as const, timeRange: { last: '1h' }, limit: 20 }
    expect(withLimit(q, {})).toEqual(q)
    expect(withLimit(q, { limit: '3' }).limit).toBe(3)
  })
  it('ask leaves the signal and window to the model', () => {
    expect(askBody('why', {}, 'UTC')).toEqual({ question: 'why', timeZone: 'UTC' })
    expect(askBody('why', { signal: 'spans', since: '2h' }, 'UTC')).toEqual({ question: 'why', signal: 'spans', timeRange: { last: '2h' }, timeZone: 'UTC' })
  })
})
