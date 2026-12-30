// The cron (every minute): evaluates the monitors that are due over compiled Basin SQL, writes state and events, and
// sends notices after. Each run is bounded: at most MAX_PER_RUN monitors, CONCURRENCY queries at a time, and no new
// evaluation starts after BUDGET_MS (the rest stay due for the next run, longest-waiting first).
import { evalWindow, evaluate, nextEvalAt, type Transition } from '../../../shared/monitors'
import { BasinError, pruneQueryStats } from '../basin'
import { measure, type Measured } from './measure'
import { formatNotices, deliver } from './notify'
import { claim, dueMonitors, isMuted, listGroups, monitorChannels, pruneEvents, saveError, saveEvaluation, type DueMonitor } from './store'

export const MAX_PER_RUN = 200
export const CONCURRENCY = 15
export const BUDGET_MS = 40_000

/** The minute of an hour that does the housekeeping. */
export const hourly = (now: number) => now % 3_600_000 < 60_000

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
  if (hourly(now)) {
    waitUntil(pruneEvents(env.DB, now).catch((e) => console.error('alert_events prune', e)))
    waitUntil(pruneQueryStats(env.DB, now).catch((e) => console.error('query_stats prune', e)))
  }
  if (due.length) console.log(`monitors: ${JSON.stringify(s)} in ${Date.now() - t0} ms`)
  return s
}

/**
 * 'claimed': another run or an edit had it, before the query or while it ran (then what it found is dropped).
 * 'error': the query failed. Else the number of notices queued. Specs: spec/monitor_cron.spock.
 */
async function evaluateOne(env: Env, m: DueMonitor, now: number, waitUntil: (p: Promise<unknown>) => void): Promise<number | 'claimed' | 'error'> {
  const held = await claim(env.DB, m, nextEvalAt(now, m.intervalMs))
  if (held === null) return 'claimed'
  let r: Measured
  try {
    r = await measure(env, m.projectId, m, now, waitUntil)
  } catch (e) {
    const msg = e instanceof BasinError ? `${e.kind}: ${e.message}` : String((e as Error)?.message ?? e)
    return (await saveError(env.DB, m, held, msg, evalWindow(now, m.windowMs), now)) ? 'error' : 'claimed'
  }
  const prev = new Map((await listGroups(env.DB, m.id)).map((g) => [g.key, g] as const))
  const e = evaluate(m, prev, r, now, await isMuted(env.DB, m.id))
  const channels = e.notices.length ? await monitorChannels(env.DB, m.id) : []
  // a notice counts as sent when there's somewhere to send it
  const sent = new Set<Transition>(channels.length ? e.notices : [])
  if (!(await saveEvaluation(env.DB, m, held, e, sent, r.window, now))) return 'claimed'
  if (sent.size) {
    const msg = formatNotices({ monitor: m, project: { slug: m.projectSlug, name: m.projectName }, window: r.window, origin: env.APP_URL.replace(/\/+$/, ''), alert: { since: m.status.alertSince ?? now, groups: e.groups } }, [...sent])
    waitUntil(Promise.all(channels.map((c) => deliver(env, c, msg).catch((err) => console.error('notify', m.id, c.id, (err as Error).message)))))
  }
  return sent.size
}
