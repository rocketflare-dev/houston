// The cron (every minute): evaluates the monitors that are due over compiled Basin SQL, writes state and events, and
// sends notices after. Each run is bounded: at most MAX_PER_RUN monitors, CONCURRENCY queries at a time, and no new
// evaluation starts after BUDGET_MS (the rest stay due for the next run, longest-waiting first).
import { evalWindow, evaluate, nextEvalAt, readRows, specQuery, type EvalResult, type MonitorSpec, type Transition } from '../../../shared/monitors'
import { basinConfig, basinQuery, BasinError, pruneQueryStats, recordQuery } from '../basin'
import { compileQuery } from '../query/compile'
import { formatNotices, deliver } from './notify'
import { claim, dueMonitors, listGroups, monitorChannels, pruneEvents, saveError, saveEvaluation, type DueMonitor } from './store'

export const MAX_PER_RUN = 200
export const CONCURRENCY = 15
export const BUDGET_MS = 40_000

export type Measured = EvalResult & { window: { from: number; to: number }; ms: number; bytesScanned: number }

/** Runs a monitor's query over its window ending at `now − EVAL_LAG_MS`, records the cost. Throws BasinError. */
export async function measure(env: Env, projectId: string, m: MonitorSpec, now: number, waitUntil: (p: Promise<unknown>) => void): Promise<Measured> {
  const window = evalWindow(now, m.windowMs)
  const { sql } = compileQuery(specQuery(m, window), { projectId, now, namespace: env.BASIN_NAMESPACE || 'houston' })
  const stat = (s: { ms: number; bytesScanned: number; filesScanned: number; rows: number; error: string | null }) =>
    waitUntil(recordQuery(env.DB, { projectId, kind: 'monitor', ...s }).catch((e) => console.error('query_stats', e)))
  try {
    const r = await basinQuery(basinConfig(env), sql)
    stat({ ms: r.ms, bytesScanned: r.bytesScanned, filesScanned: r.filesScanned, rows: r.rows.length, error: null })
    return { ...readRows(m, r.rows), window, ms: r.ms, bytesScanned: r.bytesScanned }
  } catch (e) {
    if (e instanceof BasinError && e.kind !== 'not_configured') stat({ ms: e.ms, bytesScanned: 0, filesScanned: 0, rows: 0, error: e.kind })
    throw e
  }
}

export type RunSummary = { due: number; evaluated: number; failed: number; skipped: number; notices: number }

/** One cron run. `waitUntil` takes the notification sends (and query_stats writes). */
export async function runMonitors(env: Env, waitUntil: (p: Promise<unknown>) => void, now = Date.now()): Promise<RunSummary> {
  const t0 = Date.now()
  const due = await dueMonitors(env.DB, now, MAX_PER_RUN)
  const s: RunSummary = { due: due.length, evaluated: 0, failed: 0, skipped: 0, notices: 0 }
  let i = 0
  const worker = async () => {
    while (i < due.length) {
      const m = due[i++]
      if (Date.now() - t0 > BUDGET_MS) {
        s.skipped++
        continue
      }
      try {
        const r = await evaluateOne(env, m, now, waitUntil)
        if (r === 'claimed') s.skipped++
        else if (r === 'error') s.failed++
        else {
          s.evaluated++
          s.notices += r
        }
      } catch (e) {
        s.failed++
        console.error('monitor', m.id, e)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, due.length) }, worker))
  // hourly housekeeping
  if (now % 3_600_000 < 60_000) {
    waitUntil(pruneEvents(env.DB, now).catch((e) => console.error('alert_events prune', e)))
    waitUntil(pruneQueryStats(env.DB, now).catch((e) => console.error('query_stats prune', e)))
  }
  if (due.length) console.log(`monitors: ${JSON.stringify(s)} in ${Date.now() - t0} ms`)
  return s
}

/** 'claimed': another run had it. 'error': the query failed. Else the number of notices queued. */
async function evaluateOne(env: Env, m: DueMonitor, now: number, waitUntil: (p: Promise<unknown>) => void): Promise<number | 'claimed' | 'error'> {
  if (!(await claim(env.DB, m.id, m.status.nextEvalAt, nextEvalAt(now, m.intervalMs)))) return 'claimed'
  let r: Measured
  try {
    r = await measure(env, m.projectId, m, now, waitUntil)
  } catch (e) {
    const msg = e instanceof BasinError ? `${e.kind}: ${e.message}` : String((e as Error)?.message ?? e)
    await saveError(env.DB, m, msg, evalWindow(now, m.windowMs), now)
    return 'error'
  }
  const prev = new Map((await listGroups(env.DB, m.id)).map((g) => [g.key, g] as const))
  const muted = m.mutedUntil !== null && m.mutedUntil > now
  const e = evaluate(m, prev, r, now, muted)
  const channels = e.notices.length ? await monitorChannels(env.DB, m.id) : []
  // a notice counts as sent when there's somewhere to send it
  const sent = new Set<Transition>(channels.length ? e.notices : [])
  await saveEvaluation(env.DB, m, e, sent, r.window, now)
  if (sent.size) {
    const msg = formatNotices({ monitor: m, project: { slug: m.projectSlug, name: m.projectName }, window: r.window, origin: env.APP_URL.replace(/\/+$/, '') }, [...sent])
    waitUntil(Promise.all(channels.map((c) => deliver(env, c, msg).catch((err) => console.error('notify', m.id, c.id, (err as Error).message)))))
  }
  return sent.size
}
