// The monitor editor's form state (a draft: thresholds as typed, in the unit shown) and its conversions: from the
// Explorer's query string, from a saved monitor, to the spec the API takes. Pure; the SPA and the CLI share specOf.
import { DEFAULT_INTERVAL_MS, DEFAULT_WINDOW_MS, thresholdUnit, type Comparison, type MonitorSignal, type MonitorSpec, type MonitorSpecInput } from './monitors.ts'
import type { AggFn, Filter } from './query/ast.ts'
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
