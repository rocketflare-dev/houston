import { describe, expect, it } from 'vitest'
import {
  conditionText,
  EVAL_LAG_MS,
  evalWindow,
  evaluate,
  explorerPath,
  firingFirst,
  FORGET_AFTER_MS,
  formatValue,
  groupFilter,
  MAX_GROUPS,
  monitorSpecSchema,
  nextEvalAt,
  pickDue,
  readRows,
  RESOLVED_HOLD_MS,
  specQuery,
  step,
  thresholdUnit,
  type Condition,
  type GroupState,
} from './monitors.ts'
import { parseState } from './query/url.ts'
import type { Filter } from './query/ast.ts'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 28, 12, 0, 0)
const gt5: Condition = { op: 'gt', threshold: 5, recovery: null, renotifyMs: null }

/** Steps one group through a series of values, a minute apart. */
function run(values: (number | null)[], c: Condition = gt5) {
  let s: GroupState | null = null
  const out: { state: string; notice: string | null }[] = []
  values.forEach((v, i) => {
    const r = step(s, v, c, T0 + i * MIN)
    s = r.next
    out.push({ state: r.next.state, notice: r.t?.notice ?? null })
  })
  return { out, last: s as GroupState | null }
}

const spec = { name: 'Errors', signal: 'logs' as const, filters: [] as Filter[], agg: { fn: 'count' as const }, op: 'gt' as const, threshold: 5, windowMs: 5 * MIN, intervalMs: MIN }

describe('spec', () => {
  it('takes a valid spec and fills defaults', () => {
    const m = monitorSpecSchema.parse(spec)
    expect(m).toMatchObject({ enabled: true, channelIds: [], recovery: null, renotifyMs: null, filters: [] })
  })

  it('rejects windows and intervals outside the offered sizes', () => {
    expect(monitorSpecSchema.safeParse({ ...spec, windowMs: 7 * MIN }).success).toBe(false)
    expect(monitorSpecSchema.safeParse({ ...spec, intervalMs: 90_000 }).success).toBe(false)
    expect(monitorSpecSchema.safeParse({ ...spec, renotifyMs: 1000 }).success).toBe(false)
  })

  it('checks the query with the AST rules', () => {
    const bad = monitorSpecSchema.safeParse({ ...spec, filters: [{ field: 'nope', op: 'eq', value: 1 }] })
    expect(bad.success).toBe(false)
    expect(bad.error!.issues[0].path[0]).toBe('filters')
    expect(monitorSpecSchema.safeParse({ ...spec, agg: { fn: 'p95' } }).success).toBe(false)
    expect(monitorSpecSchema.safeParse({ ...spec, groupBy: 'ts' }).success).toBe(false)
  })

  it('canonicalises promoted fields', () => {
    const m = monitorSpecSchema.parse({ ...spec, signal: 'spans', groupBy: 'attr.http.route', filters: [{ field: 'attr.http.request.method', op: 'eq', value: 'GET' }] })
    expect(m.groupBy).toBe('http_route')
    expect(m.filters[0].field).toBe('http_method')
  })

  it('wants the recovery threshold on the healthy side', () => {
    expect(monitorSpecSchema.safeParse({ ...spec, recovery: 3 }).success).toBe(true)
    expect(monitorSpecSchema.safeParse({ ...spec, recovery: 8 }).success).toBe(false)
    expect(monitorSpecSchema.safeParse({ ...spec, op: 'lt', recovery: 3 }).success).toBe(false)
    expect(monitorSpecSchema.safeParse({ ...spec, op: 'lt', recovery: 8 }).success).toBe(true)
  })

  it('dedupes channel ids and refuses unknown keys', () => {
    expect(monitorSpecSchema.parse({ ...spec, channelIds: ['a', 'a', 'b'] }).channelIds).toEqual(['a', 'b'])
    expect(monitorSpecSchema.safeParse({ ...spec, sql: 'x' }).success).toBe(false)
  })

  it('queries one value, or the worst groups first', () => {
    const one = specQuery(spec, { from: 0, to: 1 })
    expect(one).toMatchObject({ agg: { fn: 'count' }, limit: 1 })
    expect(one.groupBy).toBeUndefined()
    expect(specQuery({ ...spec, groupBy: 'service' }, { from: 0, to: 1 })).toMatchObject({ groupBy: ['service'], orderBy: { field: 'value', dir: 'desc' }, limit: MAX_GROUPS })
    expect(specQuery({ ...spec, op: 'lt', groupBy: 'service' }, { from: 0, to: 1 }).orderBy).toEqual({ field: 'value', dir: 'asc' })
  })
})

describe('scheduling', () => {
  it('ends the window EVAL_LAG_MS behind the minute', () => {
    const w = evalWindow(T0 + 42_000, 5 * MIN)
    expect(w.to).toBe(T0 - EVAL_LAG_MS)
    expect(w.to - w.from).toBe(5 * MIN)
  })

  it('runs on interval boundaries', () => {
    expect(nextEvalAt(T0 + 5_000, MIN)).toBe(T0 + MIN)
    expect(nextEvalAt(T0 + 5_000, 5 * MIN)).toBe(T0 + 5 * MIN)
    expect(nextEvalAt(T0, 5 * MIN)).toBe(T0 + 5 * MIN)
  })

  it('picks enabled, due monitors, the longest-waiting first, up to the limit', () => {
    const list = [
      { id: 'later', enabled: true, nextEvalAt: T0 + 1 },
      { id: 'off', enabled: false, nextEvalAt: 0 },
      { id: 'b', enabled: true, nextEvalAt: T0 - 2 * MIN },
      { id: 'new', enabled: true, nextEvalAt: null },
      { id: 'a', enabled: true, nextEvalAt: T0 },
    ]
    expect(pickDue(list, T0, 10).map((m) => m.id)).toEqual(['new', 'b', 'a'])
    expect(pickDue(list, T0, 2).map((m) => m.id)).toEqual(['new', 'b'])
  })
})

describe('step', () => {
  it('ok → firing (notifies once) → resolved (notifies) → ok after the hold', () => {
    const { out } = run([1, 9, 9, 9, 2])
    expect(out.map((o) => o.state)).toEqual(['ok', 'firing', 'firing', 'firing', 'resolved'])
    expect(out.map((o) => o.notice)).toEqual([null, 'firing', null, null, 'resolved'])
    const resolved = run([9, 2]).last!
    expect(step(resolved, 2, gt5, resolved.since + RESOLVED_HOLD_MS - 1).next.state).toBe('resolved')
    const settled = step(resolved, 2, gt5, resolved.since + RESOLVED_HOLD_MS)
    expect(settled.next.state).toBe('ok')
    expect(settled.t).toMatchObject({ from: 'resolved', to: 'ok', notice: null })
  })

  it('a new breach after resolving is a new alert', () => {
    expect(run([9, 1, 9]).out.map((o) => o.notice)).toEqual(['firing', 'resolved', 'firing'])
  })

  it('a first evaluation is a transition from nothing, unless it is ok', () => {
    const r = step(null, 1, gt5, T0)
    expect(r.t).toBeNull()
    expect(r.next).toMatchObject({ state: 'ok', since: T0 })
    expect(step(r.next, 1, gt5, T0 + MIN).t).toBeNull()
    expect(step(null, null, gt5, T0).t).toMatchObject({ from: null, to: 'no_data', notice: null })
    expect(step(null, 9, gt5, T0).t).toMatchObject({ from: null, to: 'firing', notice: 'firing' })
  })

  it('compares with each operator, at the edge', () => {
    expect(run([5]).out[0].state).toBe('ok')
    expect(run([5], { ...gt5, op: 'gte' }).out[0].state).toBe('firing')
    expect(run([5], { ...gt5, op: 'lt' }).out[0].state).toBe('ok')
    expect(run([4], { ...gt5, op: 'lt' }).out[0].state).toBe('firing')
    expect(run([5], { ...gt5, op: 'lte' }).out[0].state).toBe('firing')
  })

  it('holds a firing alert until the value passes the recovery threshold', () => {
    const c = { ...gt5, recovery: 3 }
    const { out } = run([9, 4, 4, 3], c)
    expect(out.map((o) => o.state)).toEqual(['firing', 'firing', 'firing', 'resolved'])
    // below the threshold but above recovery doesn't fire from ok
    expect(run([4], c).out[0].state).toBe('ok')
  })

  it('no data: silent from ok, a notice when an alert is open; the alert stays open', () => {
    expect(run([1, null]).out.map((o) => [o.state, o.notice])).toEqual([['ok', null], ['no_data', null]])
    const { out, last } = run([9, null, null])
    expect(out.map((o) => [o.state, o.notice])).toEqual([['firing', 'firing'], ['no_data', 'no_data'], ['no_data', null]])
    expect(last!.open).toBe(true)
    // data comes back: still bad → firing without a second alert; healthy → resolved
    expect(run([9, null, 9]).out.map((o) => o.notice)).toEqual(['firing', 'no_data', null])
    expect(run([9, null, 1]).out.map((o) => [o.state, o.notice])[2]).toEqual(['resolved', 'resolved'])
    // no data, then a breach with no open alert: a first alert
    expect(run([null, 9]).out.map((o) => o.notice)).toEqual([null, 'firing'])
    expect(run([null, 1]).out.map((o) => o.state)).toEqual(['no_data', 'ok'])
  })

  it('re-notifies a firing alert every renotify interval', () => {
    const c = { ...gt5, renotifyMs: 3 * MIN }
    expect(run([9, 9, 9, 9, 9, 9, 9], c).out.map((o) => o.notice)).toEqual(['firing', null, null, 'renotify', null, null, 'renotify'])
    expect(run([9, 9, 9, 9]).out.map((o) => o.notice)).toEqual(['firing', null, null, null])
  })

  it('keeps since while the state holds', () => {
    let s = step(null, 9, gt5, T0).next
    s = step(s, 9, gt5, T0 + MIN).next
    expect(s.since).toBe(T0)
    s = step(s, 1, gt5, T0 + 2 * MIN).next
    expect(s.since).toBe(T0 + 2 * MIN)
  })
})

describe('readRows', () => {
  it('reads one value; counts and sums over nothing are 0, other functions no data', () => {
    expect(readRows({ agg: { fn: 'count' } }, [{ value: 7 }])).toEqual({ groups: [{ key: '', value: 7 }], truncated: false })
    expect(readRows({ agg: { fn: 'count' } }, [])).toEqual({ groups: [{ key: '', value: 0 }], truncated: false })
    expect(readRows({ agg: { fn: 'sum' } }, [{ value: null }]).groups[0].value).toBe(0)
    expect(readRows({ agg: { fn: 'avg' } }, [{ value: null }]).groups[0].value).toBeNull()
    expect(readRows({ agg: { fn: 'error_ratio' } }, []).groups[0].value).toBeNull()
    expect(readRows({ agg: { fn: 'p95' } }, [{ value: '12.5' }]).groups[0].value).toBe(12.5)
  })

  it('reads groups by the group field, null as the empty key, and says when the list was cut', () => {
    const r = readRows({ agg: { fn: 'avg' }, groupBy: 'service' }, [{ service: 'api', value: 2 }, { service: null, value: 1 }])
    expect(r).toEqual({ groups: [{ key: 'api', value: 2 }, { key: '', value: 1 }], truncated: false })
    const full = Array.from({ length: MAX_GROUPS }, (_, i) => ({ service: `s${i}`, value: i }))
    expect(readRows({ agg: { fn: 'avg' }, groupBy: 'service' }, full).truncated).toBe(true)
  })
})

describe('evaluate', () => {
  const m = { ...gt5, agg: { fn: 'count' as const } }
  const grouped = { ...m, groupBy: 'service' }
  const prevOf = (e: ReturnType<typeof evaluate>) => new Map([...e.groups].filter((x): x is [string, GroupState] => !!x[1]))

  it('steps an ungrouped monitor and reports its state and value', () => {
    const e = evaluate(m, new Map(), { groups: [{ key: '', value: 9 }], truncated: false }, T0)
    expect(e).toMatchObject({ state: 'firing', value: 9 })
    expect(e.notices.map((n) => n.notice)).toEqual(['firing'])
  })

  it('alerts per group; the monitor reads as its worst group', () => {
    const e = evaluate(grouped, new Map(), { groups: [{ key: 'api', value: 9 }, { key: 'web', value: 1 }], truncated: false }, T0)
    expect(e.state).toBe('firing')
    expect(e.value).toBe(9)
    expect(e.notices).toEqual([expect.objectContaining({ group: 'api', notice: 'firing' })])
    expect(e.groups.get('web')!.state).toBe('ok')
  })

  it('a firing group that leaves a count result counts as 0 and resolves; an ok one is forgotten', () => {
    const e1 = evaluate(grouped, new Map(), { groups: [{ key: 'api', value: 9 }, { key: 'web', value: 1 }], truncated: false }, T0)
    const e2 = evaluate(grouped, prevOf(e1), { groups: [], truncated: false }, T0 + MIN)
    expect(e2.notices).toEqual([expect.objectContaining({ group: 'api', notice: 'resolved', value: 0 })])
    expect(e2.groups.get('web')).toBeNull()
    expect(e2.state).toBe('resolved')
  })

  it('leaves missing groups alone when the result was cut', () => {
    const e1 = evaluate(grouped, new Map(), { groups: [{ key: 'api', value: 9 }], truncated: false }, T0)
    const e2 = evaluate(grouped, prevOf(e1), { groups: [{ key: 'x', value: 10 }], truncated: true }, T0 + MIN)
    expect(e2.groups.get('api')).toEqual(e1.groups.get('api'))
    expect(e2.notices.map((n) => n.group)).toEqual(['x'])
  })

  it('a missing group of a non-count monitor has no data; forgotten after a day', () => {
    const avg = { ...grouped, agg: { fn: 'avg' as const } }
    const e1 = evaluate(avg, new Map(), { groups: [{ key: 'api', value: 1 }], truncated: false }, T0)
    const e2 = evaluate(avg, prevOf(e1), { groups: [], truncated: false }, T0 + MIN)
    expect(e2.groups.get('api')!.state).toBe('no_data')
    const e3 = evaluate(avg, prevOf(e2), { groups: [], truncated: false }, T0 + FORGET_AFTER_MS)
    expect(e3.groups.get('api')).toBeNull()
    expect(e3.transitions).toEqual([])
  })

  it('an open alert with no data is kept, however long', () => {
    const avg = { ...grouped, agg: { fn: 'avg' as const } }
    const e1 = evaluate(avg, new Map(), { groups: [{ key: 'api', value: 9 }], truncated: false }, T0)
    const e2 = evaluate(avg, prevOf(e1), { groups: [], truncated: false }, T0 + FORGET_AFTER_MS * 2)
    expect(e2.groups.get('api')).toMatchObject({ state: 'no_data', open: true })
  })

  it('muted: states move, alerts open, nothing is sent', () => {
    const e = evaluate(m, new Map(), { groups: [{ key: '', value: 9 }], truncated: false }, T0, true)
    expect(e.notices).toEqual([])
    expect(e.transitions).toHaveLength(1)
    expect(e.groups.get('')!.open).toBe(true)
  })
})

describe('display', () => {
  it('shows error rates in percent and durations in ms', () => {
    expect(thresholdUnit({ fn: 'error_ratio' })).toEqual({ suffix: '%', scale: 0.01 })
    expect(formatValue({ fn: 'error_ratio' }, 0.0123)).toBe('1.23%')
    expect(formatValue({ fn: 'p95', field: 'duration_ns' }, 312_000_000)).toBe('312 ms')
    expect(formatValue({ fn: 'count' }, 42)).toBe('42')
    expect(formatValue({ fn: 'count' }, null)).toBe('–')
  })

  it('describes the condition', () => {
    expect(conditionText({ agg: { fn: 'error_ratio' }, op: 'gt', threshold: 0.01, windowMs: 5 * MIN })).toBe('error rate > 1% over 5m')
    expect(conditionText({ agg: { fn: 'p95', field: 'duration_ns' }, op: 'gte', threshold: 5e8, windowMs: 60 * MIN, groupBy: 'http_route' })).toBe('p95(duration_ns) ≥ 500 ms over 1h per http_route')
  })

  it('reads group keys back as the field’s type', () => {
    expect(groupFilter('spans', 'http_status', '500')).toEqual({ field: 'http_status', op: 'eq', value: 500 })
    expect(groupFilter('logs', 'service', 'api')).toEqual({ field: 'service', op: 'eq', value: 'api' })
    expect(groupFilter('logs', 'service', '')).toEqual({ field: 'service', op: 'exists', value: false })
  })

  it('links to the Explorer with the monitor’s query, or one group of it', () => {
    const m = { ...spec, agg: { fn: 'error_ratio' as const }, filters: [{ field: 'service', op: 'eq' as const, value: 'api' }], groupBy: 'http_route' }
    const path = explorerPath(m, { from: 1000, to: 2000 }, 'demo')
    expect(path.startsWith('/explorer?')).toBe(true)
    const st = parseState(path.slice(path.indexOf('?')))
    expect(st).toMatchObject({ project: 'demo', signal: 'logs', range: { from: 1000, to: 2000 }, agg: { fn: 'error_ratio' }, groupBy: ['http_route'] })
    const one = parseState(explorerPath(m, { from: 1000, to: 2000 }, 'demo', '/users').split('?')[1])
    expect(one.filters).toEqual([m.filters[0], { field: 'http_route', op: 'eq', value: '/users' }])
    expect(one.groupBy).toEqual([])
  })
})

it('lists firing monitors first, in the order they came, and a disabled one with the rest', () => {
  const m = (id: string, state: 'ok' | 'firing' | 'error', enabled = true) => ({ id, enabled, status: { state } })
  const list = [m('a', 'ok'), m('b', 'firing', false), m('c', 'firing'), m('d', 'error'), m('e', 'firing')]
  expect(firingFirst(list).map((x) => x.id)).toEqual(['c', 'e', 'a', 'b', 'd'])
})
