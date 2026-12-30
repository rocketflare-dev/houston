// Monitors: the spec (what to measure, the condition, how often), the evaluation window, and the state machine that
// turns each evaluation into group states, events and notices. Pure; the cron (worker/lib/monitors/run.ts) does I/O.
//
// Per group (one group `''` when the monitor has no group-by):
//   ok ──breach──▶ firing ──clears──▶ resolved ──hold──▶ ok         (firing notifies once; resolved notifies)
//   any ──no value──▶ no_data ──value──▶ firing / resolved / ok     (an open alert stays open through no_data)
// A failed query sets the monitor (not its groups) to `error`; groups keep their state, so nothing re-notifies.
import { z } from 'zod'
import { filterSchema, parseField, querySchema, type AggFn, type Filter, type Query, type QueryInput, type TimeRange } from './query/ast.ts'
import { EXPLORER_PATH, stateToSearch, type ExplorerState } from './query/url.ts'
import { SEARCH_LAG_MS } from './freshness.ts'

export const MONITOR_SIGNALS = ['logs', 'spans'] as const
export type MonitorSignal = (typeof MONITOR_SIGNALS)[number]

export const COMPARISONS = ['gt', 'gte', 'lt', 'lte'] as const
export type Comparison = (typeof COMPARISONS)[number]
export const COMPARISON_LABEL: Record<Comparison, string> = { gt: '>', gte: '≥', lt: '<', lte: '≤' }

const MIN = 60_000
const HOUR = 60 * MIN
/** Windows match histogram bucket sizes, so the preview chart's buckets are the monitor's own windows. */
export const WINDOWS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * MIN)
export const INTERVALS = [1, 2, 5, 10, 15, 30, 60].map((m) => m * MIN)
export const RENOTIFY = [30, 60, 120, 240, 720, 1440].map((m) => m * MIN)
/** A new monitor's window and interval (the SPA form and the CLI): every 5 min over the last 5 min. */
export const DEFAULT_WINDOW_MS = 5 * MIN
export const DEFAULT_INTERVAL_MS = 5 * MIN

/**
 * Data lands about a roll interval (60 s) after ingest, ~95 s at p95 (docs/basin-spike.md). Every evaluation window
 * ends this far behind now (rounded down to the minute), so it only covers data that has landed: the search lag plus
 * a minute, since a check that runs early misses rows for good.
 */
export const EVAL_LAG_MS = SEARCH_LAG_MS + MIN
/** A resolved group reads `resolved` for this long before it settles to `ok`. */
export const RESOLVED_HOLD_MS = 15 * MIN
/** A grouped monitor watches at most this many groups (the worst by value). */
export const MAX_GROUPS = 20
/** A group that left the results and has no value stays this long in `no_data`, then is forgotten. */
export const FORGET_AFTER_MS = 24 * HOUR
export const MAX_CHANNELS = 10

/** Functions whose value over no rows is 0, not "no data". */
export const ZERO_WHEN_EMPTY: readonly AggFn[] = ['count', 'count_distinct', 'sum']

const name = z.string().trim().min(1).max(120)

export const monitorSpecSchema = z
  .object({
    name,
    signal: z.enum(MONITOR_SIGNALS),
    filters: z.array(filterSchema).max(30).default([]),
    search: z.string().max(256).optional(),
    agg: z.object({ fn: z.enum(['count', 'count_distinct', 'avg', 'min', 'max', 'sum', 'p50', 'p90', 'p95', 'p99', 'error_ratio']), field: z.string().max(140).optional() }).strict(),
    /** One field: each value is its own alert. */
    groupBy: z.string().max(140).optional(),
    op: z.enum(COMPARISONS),
    threshold: z.number().finite(),
    /** Hysteresis: once firing, the value must get past this (instead of the threshold) to resolve. */
    recovery: z.number().finite().nullable().optional(),
    windowMs: z.number().int().refine((v) => WINDOWS.includes(v), 'not an offered window'),
    intervalMs: z.number().int().refine((v) => INTERVALS.includes(v), 'not an offered interval'),
    renotifyMs: z.number().int().refine((v) => RENOTIFY.includes(v), 'not an offered interval').nullable().optional(),
    enabled: z.boolean().default(true),
    channelIds: z.array(z.string().max(64)).max(MAX_CHANNELS).default([]),
  })
  .strict()
  .superRefine((m, ctx) => {
    const q = querySchema.safeParse(specQueryInput(m, { from: 0, to: m.windowMs }))
    if (!q.success)
      for (const i of q.error.issues) {
        const [head, ...rest] = i.path
        // the AST's paths, as the spec names them
        const path = head === 'groupBy' ? ['groupBy'] : head === 'filters' || head === 'agg' || head === 'search' ? [head, ...rest] : ['query']
        ctx.addIssue({ code: 'custom', path: path as (string | number)[], message: i.message })
      }
    if (m.recovery != null) {
      const ok = m.op === 'gt' || m.op === 'gte' ? m.recovery <= m.threshold : m.recovery >= m.threshold
      if (!ok) ctx.addIssue({ code: 'custom', path: ['recovery'], message: m.op.startsWith('g') ? 'recovery must be at or below the threshold' : 'recovery must be at or above the threshold' })
    }
  })
  // fields as the compiler names them (attr.http.route → http_route), like querySchema does
  .transform((m) => {
    const q = querySchema.parse(specQueryInput(m, { from: 0, to: m.windowMs }))
    return { ...m, filters: q.filters, agg: q.agg!, ...(m.groupBy && { groupBy: q.groupBy![0] }), channelIds: [...new Set(m.channelIds)], recovery: m.recovery ?? null, renotifyMs: m.renotifyMs ?? null }
  })
export type MonitorSpec = z.output<typeof monitorSpecSchema>
export type MonitorSpecInput = z.input<typeof monitorSpecSchema>

type SpecLike = { signal: MonitorSignal; filters: Filter[]; search?: string; agg: { fn: AggFn; field?: string }; groupBy?: string; op: Comparison }

/** The AST a spec evaluates over a window: grouped monitors take the worst MAX_GROUPS groups. */
export function specQueryInput(m: SpecLike, range: { from: number; to: number }): QueryInput {
  const worstFirst = m.op === 'gt' || m.op === 'gte' ? 'desc' : 'asc'
  return {
    signal: m.signal,
    timeRange: range,
    filters: m.filters,
    ...(m.search && { search: m.search }),
    agg: m.agg,
    ...(m.groupBy ? { groupBy: [m.groupBy], orderBy: { field: 'value', dir: worstFirst }, limit: MAX_GROUPS } : { limit: 1 }),
  }
}
export const specQuery = (m: SpecLike, range: { from: number; to: number }): Query => querySchema.parse(specQueryInput(m, range))

/** The window an evaluation at `now` covers: [to − window, to), `to` = the minute − EVAL_LAG_MS. */
export function evalWindow(now: number, windowMs: number): { from: number; to: number } {
  const to = Math.floor(now / MIN) * MIN - EVAL_LAG_MS
  return { from: to - windowMs, to }
}

/** The next run: the next multiple of the interval (so 5-minute monitors run at :00, :05, …). */
export const nextEvalAt = (now: number, intervalMs: number) => Math.floor(now / intervalMs) * intervalMs + intervalMs

/** Monitors the cron should run now: enabled and due, the longest-waiting first, at most `limit`. */
export function pickDue<T extends { enabled: boolean; nextEvalAt: number | null }>(list: T[], now: number, limit: number): T[] {
  return list
    .filter((m) => m.enabled && (m.nextEvalAt ?? 0) <= now)
    .sort((a, b) => (a.nextEvalAt ?? 0) - (b.nextEvalAt ?? 0))
    .slice(0, limit)
}

export const compare = (op: Comparison, value: number, threshold: number) =>
  op === 'gt' ? value > threshold : op === 'gte' ? value >= threshold : op === 'lt' ? value < threshold : value <= threshold

// --- the state machine ---

export const GROUP_STATES = ['ok', 'firing', 'resolved', 'no_data'] as const
export type GroupStateName = (typeof GROUP_STATES)[number]
export type MonitorStateName = GroupStateName | 'error'

/** The order of a list of every project's monitors: the firing ones first (a disabled one isn't), else as they came. */
export function firingFirst<M extends { enabled: boolean; status: { state: MonitorStateName } }>(monitors: readonly M[]): M[] {
  const firing = (m: M) => Number(m.enabled && m.status.state === 'firing')
  return [...monitors].sort((a, b) => firing(b) - firing(a))
}

export type GroupState = {
  state: GroupStateName
  since: number
  value: number | null
  /** An alert went out (or would have, if muted) and no resolved notice has followed. */
  open: boolean
  notifiedAt: number | null
  /** Last evaluation that returned this group. */
  seenAt: number
}

export type NoticeKind = 'firing' | 'resolved' | 'no_data' | 'renotify'
export type Transition = { group: string; from: GroupStateName | null; to: GroupStateName; value: number | null; notice: NoticeKind | null }

export type Condition = { op: Comparison; threshold: number; recovery: number | null; renotifyMs: number | null }

/** Time between two evaluations, by the minutes they ran in: runs start a little late, never equally late. */
const elapsed = (from: number, now: number) => (Math.floor(now / MIN) - Math.floor(from / MIN)) * MIN

/**
 * One group, one evaluation. `value` null = no data. Returns the next state and, when the state changes or a
 * reminder is due, a transition with the notice to send (null when it's silent).
 */
export function step(prev: GroupState | null, value: number | null, c: Condition, now: number, group = ''): { next: GroupState; t: Transition | null } {
  const p: GroupState = prev ?? { state: 'ok', since: now, value: null, open: false, notifiedAt: null, seenAt: now }
  const from = prev ? prev.state : null
  const move = (state: GroupStateName, patch: Partial<GroupState>, notice: NoticeKind | null) => {
    const next = { ...p, ...patch, value, state, since: state === p.state && prev ? p.since : now }
    // a group first seen healthy is not news; first seen anything else is
    const changed = prev ? state !== p.state : state !== 'ok'
    return { next, t: changed || notice ? { group, from, to: state, value, notice } : null }
  }
  if (value === null) {
    if (p.state === 'no_data') return move('no_data', {}, null)
    // an open alert whose data stopped: say so (the thing may be down); otherwise silent
    return move('no_data', {}, p.open ? 'no_data' : null)
  }
  // while an alert is open it holds until the value gets past the recovery threshold
  const bad = p.open ? compare(c.op, value, c.recovery ?? c.threshold) : compare(c.op, value, c.threshold)
  if (bad) {
    if (!p.open) return move('firing', { open: true, notifiedAt: now }, 'firing')
    const last = p.notifiedAt ?? p.since
    if (p.state === 'firing' && c.renotifyMs && elapsed(last, now) >= c.renotifyMs) return move('firing', { notifiedAt: now }, 'renotify')
    return move('firing', {}, null) // dedupe: one alert per episode
  }
  if (p.open) return move('resolved', { open: false, notifiedAt: now }, 'resolved')
  if (p.state === 'resolved' && elapsed(p.since, now) < RESOLVED_HOLD_MS) return move('resolved', {}, null)
  return move('ok', {}, null)
}

export type EvalResult = { groups: { key: string; value: number | null }[]; truncated: boolean }

/** SQL rows (`value`, plus the group field) as an EvalResult. */
export function readRows(m: { agg: { fn: AggFn }; groupBy?: string | null }, rows: Record<string, unknown>[]): EvalResult {
  const zero = ZERO_WHEN_EMPTY.includes(m.agg.fn)
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? (zero ? 0 : null) : Number.isFinite(Number(v)) ? Number(v) : null)
  if (!m.groupBy) return { groups: [{ key: '', value: rows.length ? num(rows[0].value) : zero ? 0 : null }], truncated: false }
  const g = m.groupBy
  return { groups: rows.map((r) => ({ key: r[g] == null ? '' : String(r[g]), value: num(r.value) })), truncated: rows.length >= MAX_GROUPS }
}

export type Evaluation = {
  /** Every group's next state; null = forget the group. */
  groups: Map<string, GroupState | null>
  transitions: Transition[]
  /** Transitions with a notice; empty while muted. */
  notices: Transition[]
  state: GroupStateName
  value: number | null
}

const RANK: Record<GroupStateName, number> = { firing: 3, no_data: 2, resolved: 1, ok: 0 }

/** The monitor's state: its worst group's (firing > no_data > resolved > ok). */
export function summarise(groups: Iterable<GroupState>, op: Comparison): { state: GroupStateName; value: number | null } {
  let state: GroupStateName = 'ok'
  let value: number | null = null
  for (const g of groups) {
    if (RANK[g.state] > RANK[state]) state = g.state
    if (g.value !== null && (value === null || (op.startsWith('g') ? g.value > value : g.value < value))) value = g.value
  }
  return { state, value }
}

/**
 * Applies one evaluation to every group. Groups in the result step with their value. A known group missing from it
 * steps with 0 (counts) or no data, unless the result was cut at MAX_GROUPS (then it's unknown and left as it is);
 * one that would be `ok` is forgotten, and one in `no_data` longer than FORGET_AFTER_MS too.
 */
export function evaluate(m: Condition & { agg: { fn: AggFn }; groupBy?: string | null }, prev: Map<string, GroupState>, r: EvalResult, now: number, muted = false): Evaluation {
  const groups = new Map<string, GroupState | null>()
  const transitions: Transition[] = []
  const seen = new Set<string>()
  for (const { key, value } of r.groups) {
    if (seen.has(key)) continue
    seen.add(key)
    const { next, t } = step(prev.get(key) ?? null, value, m, now, key)
    groups.set(key, { ...next, seenAt: now })
    if (t) transitions.push(t)
  }
  const absent = m.groupBy && ZERO_WHEN_EMPTY.includes(m.agg.fn) ? 0 : null
  for (const [key, p] of prev) {
    if (seen.has(key)) continue
    if (r.truncated) {
      groups.set(key, p)
      continue
    }
    const { next, t } = step(p, absent, m, now, key)
    const forget = (next.state === 'ok' && !next.open) || (next.state === 'no_data' && !next.open && now - p.seenAt >= FORGET_AFTER_MS)
    groups.set(key, forget ? null : next)
    if (t && !(forget && !t.notice)) transitions.push(t)
  }
  const kept = [...groups.values()].filter((g): g is GroupState => !!g)
  return { groups, transitions, notices: muted ? [] : transitions.filter((t) => t.notice), ...summarise(kept, m.op) }
}

// --- display: shared by the UI and the notifications ---

/** How a threshold is typed and shown: error rates in percent, durations in ms, anything else as it is. */
export function thresholdUnit(agg: { fn: AggFn; field?: string }): { suffix: string; scale: number } {
  if (agg.fn === 'error_ratio') return { suffix: '%', scale: 0.01 }
  if (agg.field === 'duration_ns' && agg.fn !== 'count' && agg.fn !== 'count_distinct') return { suffix: 'ms', scale: 1e6 }
  return { suffix: '', scale: 1 }
}

/** A value in the threshold's unit: `2.5%`, `310 ms`, `42`. */
export function formatValue(agg: { fn: AggFn; field?: string }, v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '–'
  const u = thresholdUnit(agg)
  const n = v / u.scale
  const s = Math.abs(n) >= 1000 || Number.isInteger(n) ? String(Math.round(n * 100) / 100) : String(Number(n.toPrecision(3)))
  return u.suffix === '%' ? `${s}%` : u.suffix ? `${s} ${u.suffix}` : s
}

export const formatWindow = (ms: number) => (ms % HOUR === 0 ? `${ms / HOUR}h` : `${ms / MIN}m`)

const FN: Record<AggFn, string> = { count: 'count', count_distinct: 'distinct', avg: 'avg', min: 'min', max: 'max', sum: 'sum', p50: 'p50', p90: 'p90', p95: 'p95', p99: 'p99', error_ratio: 'error rate' }
export const aggText = (agg: { fn: AggFn; field?: string }) => (agg.field ? `${FN[agg.fn]}(${agg.field})` : FN[agg.fn])

/** `error rate > 1% over 5m`, `p95(duration_ns) ≥ 500 ms over 15m per http_route`. */
export function conditionText(m: { agg: { fn: AggFn; field?: string }; op: Comparison; threshold: number; windowMs: number; groupBy?: string | null }): string {
  return `${aggText(m.agg)} ${COMPARISON_LABEL[m.op]} ${formatValue(m.agg, m.threshold)} over ${formatWindow(m.windowMs)}${m.groupBy ? ` per ${m.groupBy}` : ''}`
}

/** The filter that picks one group: group keys are text, so numbers and booleans are read back. */
export function groupFilter(signal: MonitorSignal, field: string, key: string): Filter {
  if (key === '') return { field, op: 'exists', value: false }
  const ref = parseField(signal, field)
  if (ref?.kind === 'column' && ref.type === 'number' && Number.isFinite(Number(key))) return { field, op: 'eq', value: Number(key) }
  if (ref?.kind === 'column' && ref.type === 'bool') return { field, op: 'eq', value: key === 'true' }
  return { field, op: 'eq', value: key }
}

/** The Explorer state that shows a monitor's query over a window (one group's events when `group` is given). */
export function explorerState(m: SpecLike, range: TimeRange, project?: string, group?: string): ExplorerState {
  const filters = m.groupBy && group !== undefined ? [...m.filters, groupFilter(m.signal, m.groupBy, group)] : m.filters
  return { ...(project && { project }), signal: m.signal, range, filters, search: m.search ?? '', agg: m.agg, groupBy: m.groupBy && group === undefined ? [m.groupBy] : [] }
}
export const explorerPath = (m: SpecLike, range: TimeRange, project?: string, group?: string) => EXPLORER_PATH + '?' + stateToSearch(explorerState(m, range, project, group))

// --- links ---

export const monitorHref = (m: { id: string }, project: string | null) => `/monitors/${m.id}?project=${encodeURIComponent(project ?? '')}`
/** The list, of one project or of all of them. */
export const monitorsHref = (scope: string | null) => `/monitors?project=${encodeURIComponent(scope ?? '')}`
