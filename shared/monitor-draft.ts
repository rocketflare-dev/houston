// The monitor editor's form state (a draft: thresholds as typed, in the unit shown) and its conversions: from the
// Explorer's query string, from a saved monitor, to the spec the API takes. Pure; the SPA and the CLI share specOf.
// Below it, the spec the `monitors` commands build from their arguments.
import { COMPARISONS, DEFAULT_INTERVAL_MS, DEFAULT_WINDOW_MS, formatWindow, INTERVALS, RENOTIFY, thresholdUnit, WINDOWS, type Comparison, type MonitorSignal, type MonitorSpec, type MonitorSpecInput } from './monitors.ts'
import { durationMs, type AggFn, type Filter } from './query/ast.ts'
import { CliSyntaxError, parseAgg, parseFieldList, parseFilters } from './query/cli-filters.ts'
import { signalOf } from './query/cli-query.ts'
import { parseState } from './query/url.ts'

export type MonitorDraft = {
  name: string
  signal: MonitorSignal
  filters: Filter[]
  search: string
  agg: { fn: AggFn; field?: string }
  /** At most one field (the form's "per"). */
  groupBy: string[]
  op: Comparison
  /** As typed, in thresholdUnit(agg) (percent, ms, or as it is). */
  threshold: string
  recovery: string
  windowMs: number
  intervalMs: number
  renotifyMs: number | null
  enabled: boolean
  channelIds: string[]
}

/** What's wrong with a draft's thresholds: none typed, or a recovery that isn't a number. */
export type DraftProblem = 'no_threshold' | 'bad_recovery'

/** Text in the threshold's unit → the stored value; blank → null; anything else NaN. */
export function parseThreshold(text: string, agg: { fn: AggFn; field?: string }): number | null {
  if (text.trim() === '') return null
  const n = Number(text)
  return Number.isFinite(n) ? n * thresholdUnit(agg).scale : NaN
}

/** A stored value as the form shows it (6 significant digits, so 0.012 reads 1.2 and not 1.2000000000000002). */
export const thresholdText = (v: number | null | undefined, agg: { fn: AggFn; field?: string }) =>
  v == null ? '' : String(Number((v / thresholdUnit(agg).scale).toPrecision(6)))

/** A new monitor from a query string (the Explorer's "Create monitor" passes its own). */
export function draftFromSearch(search: string): MonitorDraft {
  const st = parseState(search, 'logs')
  const agg = st.agg ?? { fn: 'error_ratio' as AggFn }
  return {
    name: '',
    signal: st.signal,
    filters: st.filters,
    search: st.search,
    agg,
    groupBy: st.groupBy.slice(0, 1),
    op: 'gt',
    threshold: agg.fn === 'error_ratio' ? '1' : '',
    recovery: '',
    windowMs: DEFAULT_WINDOW_MS,
    intervalMs: DEFAULT_INTERVAL_MS,
    renotifyMs: null,
    enabled: true,
    channelIds: [],
  }
}

/** A saved monitor (or any spec) as a draft. */
export function draftFromSpec(m: MonitorSpec): MonitorDraft {
  return {
    name: m.name,
    signal: m.signal,
    filters: m.filters,
    search: m.search ?? '',
    agg: m.agg,
    groupBy: m.groupBy ? [m.groupBy] : [],
    op: m.op,
    threshold: thresholdText(m.threshold, m.agg),
    recovery: thresholdText(m.recovery, m.agg),
    windowMs: m.windowMs,
    intervalMs: m.intervalMs,
    renotifyMs: m.renotifyMs ?? null,
    enabled: m.enabled,
    channelIds: m.channelIds,
  }
}

/** The spec to send, and the first problem with its thresholds (the spec then holds 0 / null in their place). */
export function draftToSpec(d: MonitorDraft): { spec: MonitorSpecInput; problem: DraftProblem | null } {
  const threshold = parseThreshold(d.threshold, d.agg)
  const recovery = parseThreshold(d.recovery, d.agg)
  const problem: DraftProblem | null = threshold === null || Number.isNaN(threshold) ? 'no_threshold' : Number.isNaN(recovery) ? 'bad_recovery' : null
  return {
    spec: {
      ...chartSpec(d),
      name: d.name.trim(),
      threshold: threshold === null || Number.isNaN(threshold) ? 0 : threshold,
      recovery: recovery === null || Number.isNaN(recovery) ? null : recovery,
      renotifyMs: d.renotifyMs,
      enabled: d.enabled,
      channelIds: d.channelIds,
    },
    problem,
  }
}

/** What the chart depends on (no name, threshold or channels), so typing those doesn't re-query. */
export function chartSpec(d: MonitorDraft): Omit<MonitorSpecInput, 'name'> {
  return {
    signal: d.signal,
    filters: d.filters,
    ...(d.search && { search: d.search }),
    agg: d.agg,
    ...(d.groupBy[0] && { groupBy: d.groupBy[0] }),
    op: d.op,
    threshold: 0,
    windowMs: d.windowMs,
    intervalMs: d.intervalMs,
  }
}

/** The spec part of a monitor, what PUT takes (the rest is state). */
export function specOf(m: MonitorSpecInput): MonitorSpecInput {
  return {
    name: m.name,
    signal: m.signal,
    filters: m.filters,
    ...(m.search && { search: m.search }),
    agg: m.agg,
    ...(m.groupBy && { groupBy: m.groupBy }),
    op: m.op,
    threshold: m.threshold,
    recovery: m.recovery,
    windowMs: m.windowMs,
    intervalMs: m.intervalMs,
    renotifyMs: m.renotifyMs,
    enabled: m.enabled,
    channelIds: m.channelIds,
  }
}

// --- the commands ---

export const EVENTS_LIMIT = 50
export const SERIES_DEFAULT_HOURS = 3

/** A monitor's id, as opposed to the first filter of an unsaved spec. */
export const isMonitorId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)

/** A spec as text, field by field; absent ones keep the base's value or get the default. */
export type SpecArgs = {
  name?: string
  signal?: string
  search?: string
  agg?: string
  by?: string
  op?: string
  threshold?: string
  /** `none` clears it */
  recovery?: string
  window?: string
  every?: string
  /** `none`: no reminders */
  renotify?: string
  /** replaces the base's; none for an empty list */
  channel?: string[]
  enabled?: boolean
  disabled?: boolean
}
export type PartialSpec = Partial<MonitorSpecInput>

const OPS: Record<string, string> = { '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' }

function pickMs(flag: string, v: string, list: readonly number[]): number {
  const ms = durationMs(v)
  if (!list.includes(ms)) throw new CliSyntaxError(`${flag} ${v}: one of ${list.map(formatWindow).join(', ')}`)
  return ms
}
function num(flag: string, v: string): number {
  const n = Number(v)
  if (v.trim() === '' || !Number.isFinite(n)) throw new CliSyntaxError(`${flag} ${v}: a number`)
  return n
}

/** The spec from filters and arguments over `base` (an existing monitor, or a spec given whole); filters replace the base's when given. */
export function specFrom(args: readonly string[], o: SpecArgs, base?: PartialSpec): PartialSpec {
  const s: PartialSpec = { ...base }
  const signal = o.signal ? signalOf(o.signal) : (s.signal ?? 'logs')
  s.signal = signal
  if (o.name) s.name = o.name
  if (args.length) s.filters = parseFilters(signal, args)
  if (o.search !== undefined) s.search = o.search || undefined
  if (o.agg) s.agg = parseAgg(signal, o.agg)
  if (!s.agg) s.agg = { fn: 'count' }
  if (o.by !== undefined) s.groupBy = o.by ? parseFieldList(signal, o.by)[0] : undefined
  if (o.op) {
    const op = OPS[o.op] ?? o.op
    if (!(COMPARISONS as readonly string[]).includes(op)) throw new CliSyntaxError(`--op ${o.op}: gt, gte, lt or lte`)
    s.op = op as Comparison
  }
  s.op ??= 'gt'
  if (o.threshold !== undefined) s.threshold = num('--threshold', o.threshold)
  if (o.recovery !== undefined) s.recovery = o.recovery === '' || o.recovery === 'none' ? null : num('--recovery', o.recovery)
  if (o.window) s.windowMs = pickMs('--window', o.window, WINDOWS)
  s.windowMs ??= DEFAULT_WINDOW_MS
  if (o.every) s.intervalMs = pickMs('--every', o.every, INTERVALS)
  s.intervalMs ??= DEFAULT_INTERVAL_MS
  if (o.renotify !== undefined) s.renotifyMs = o.renotify === 'none' ? null : pickMs('--renotify', o.renotify, RENOTIFY)
  if (o.channel) s.channelIds = o.channel
  const enabled = o.disabled ? false : o.enabled
  if (enabled !== undefined) s.enabled = enabled
  return s
}

/** `monitors create`: a name and a threshold have no default. */
export function newSpec(args: readonly string[], o: SpecArgs, base?: PartialSpec): PartialSpec {
  const s = specFrom(args, o, base)
  if (!s.name) throw new CliSyntaxError('--name is required.')
  if (s.threshold === undefined) throw new CliSyntaxError('--threshold is required.')
  return s
}

/** `monitors test` of a spec that isn't saved. */
export function testSpec(args: readonly string[], o: SpecArgs, base?: PartialSpec): PartialSpec {
  const s = specFrom(args, o, base)
  if (s.threshold === undefined) throw new CliSyntaxError('--threshold is required to test a spec.')
  return s
}

/** `monitors series` of a spec that isn't saved: the values don't depend on the threshold, but the API wants one. */
export const seriesSpec = (args: readonly string[], o: SpecArgs, base?: PartialSpec): PartialSpec => {
  const s = specFrom(args, o, base)
  return { ...s, threshold: s.threshold ?? 0 }
}

/** `monitors mute`: for this long, or until unmuted. */
export function muteBody(duration: string | undefined): { forMs?: number } {
  if (duration === undefined) return {}
  const forMs = durationMs(duration)
  if (!(forMs > 0)) throw new CliSyntaxError('--for: a duration like 30m, 2h, 1d')
  return { forMs }
}
