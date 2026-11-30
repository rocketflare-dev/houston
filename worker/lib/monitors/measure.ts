// What a monitor measures: the cron's evaluation (measure), Test now (dryRun) and the charts (series), all from one
// spec → query (shared/monitors.ts specQuery), so a chart's series are the groups the latest evaluation looks at.
import { evalWindow, evaluate, readRows, specQuery, type EvalResult, type GroupState, type MonitorSpec } from '../../../shared/monitors'
import type { MonitorSeriesResponse, MonitorTestResponse } from '../../../shared/query/responses'
import { basinNamespace, basinRunner } from '../basin'
import { compileQuery, compileSeries } from '../query/compile'

/** Chart lengths a series may ask for, hours. */
export const SERIES_HOURS = [1, 3, 6, 12, 24]
/** A chart has at most this many windows (a 1-minute monitor charts 6 hours at most). */
export const MAX_SERIES_BUCKETS = 360

type WaitUntil = (p: Promise<unknown>) => void
type SeriesSpec = Pick<MonitorSpec, 'signal' | 'filters' | 'search' | 'agg' | 'groupBy' | 'op' | 'windowMs'>

export type Measured = EvalResult & { window: { from: number; to: number }; ms: number; bytesScanned: number }

/** Runs a monitor's query over its window ending at `now − EVAL_LAG_MS`, records the cost. Throws BasinError. */
export async function measure(env: Env, projectId: string, m: SeriesSpec, now: number, waitUntil: WaitUntil): Promise<Measured> {
  const window = evalWindow(now, m.windowMs)
  const { sql } = compileQuery(specQuery(m, window), { projectId, now, namespace: basinNamespace(env) })
  const r = await basinRunner(env, waitUntil)(sql, { kind: 'monitor', projectId })
  return { ...readRows(m, r.rows), window, ms: r.ms, bytesScanned: r.bytesScanned }
}

/** Test now: what an evaluation at `now` would do from the groups' states `prev`, without saving anything. */
export async function dryRun(env: Env, projectId: string, m: MonitorSpec, prev: Map<string, GroupState>, muted: boolean, now: number, waitUntil: WaitUntil): Promise<MonitorTestResponse> {
  const r = await measure(env, projectId, m, now, waitUntil)
  const e = evaluate(m, prev, r, now, muted)
  const groups = [...e.groups].filter(([, g]) => g).map(([key, g]) => ({ key, value: g!.value, state: g!.state }))
  return { window: r.window, state: e.state, value: e.value, groups, transitions: e.transitions, notices: e.notices.length, truncated: r.truncated, meta: { ms: r.ms, bytesScanned: r.bytesScanned } }
}

/**
 * The chart's range: whole windows back from the latest evaluation window's end, `hours` long, at most
 * MAX_SERIES_BUCKETS windows.
 */
export function seriesRange(now: number, windowMs: number, hours: number): { from: number; to: number } {
  const { to } = evalWindow(now, windowMs)
  const span = Math.min(hours * 3_600_000, windowMs * MAX_SERIES_BUCKETS)
  return { from: to - Math.ceil(span / windowMs) * windowMs, to }
}

/**
 * The value per window over the last `hours` (one of SERIES_HOURS), one series per group the latest evaluation would
 * check (its worst MAX_GROUPS). One query. Throws BasinError.
 */
export async function series(env: Env, projectId: string, m: SeriesSpec, hours: number, now: number, waitUntil: WaitUntil): Promise<MonitorSeriesResponse> {
  const range = seriesRange(now, m.windowMs, hours)
  const h = compileSeries(specQuery(m, evalWindow(now, m.windowMs)), range, { projectId, now, namespace: basinNamespace(env) }, m.windowMs)
  const r = await basinRunner(env, waitUntil)(h.sql, { kind: 'monitor_series', projectId })
  return { buckets: r.rows, bucketSeconds: h.bucketSeconds, topN: h.topN, meta: { ms: r.ms, bytesScanned: r.bytesScanned, ...range } }
}
