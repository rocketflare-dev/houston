// Ingest's side of issues: a request's errors, held for about 10 s with those of the isolate's other requests, then
// written to D1 in one batch. Runs in `waitUntil` after the send, and can neither delay nor fail ingest.
//
// Requests share the held data and nothing else. A binding call, a timer or a promise belongs to the request that made
// it: used from another's, the runtime throws "Cannot perform I/O on behalf of a different request"
// (developers.cloudflare.com/workers/observability/errors). So the request that opens a window sleeps in its own
// waitUntil and writes with its own env; the rest leave their errors and finish. waitUntil work is cancelled 30 s after
// the response (…/runtime-apis/context), so a window left overdue is taken over by the next request (held.ts).
import { extractOccurrences, type IssueSource } from '../../../shared/issues/extract'
import { issueId } from '../../../shared/issues/fingerprint'
import type { Signal } from '../../../shared/otlp/schema'
import type { Row } from '../../../shared/otlp/validate'
import { allowed } from '../rate-limit'
import { entriesOf, HeldIssues, type Held } from './held'
import { saveIssues } from './store'

/** Distinct issues written per flush, exceptions first. */
export const MAX_PER_FLUSH = 20
/** After finding a project full, how long its new issues are skipped without counting again (a count reads every one). */
export const FULL_RECHECK_MS = 10 * 60_000

/** ISSUES=off stops every issue write; anything else, or missing, records. */
export const issuesOn = (env: Env) => String(env.ISSUES ?? '').trim().toLowerCase() !== 'off'

export const held = new HeldIssues()
const fullUntil = new Map<string, number>()
/** The wait before a flush, replaced in tests. */
export const timer = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) }
/** Tests: a fresh isolate. */
export function resetIssues() {
  held.clear()
  fullUntil.clear()
}

/**
 * Hands the errors in a request's rows over once its send is done; nothing when any of it failed. Never throws or
 * rejects. A chain and not one async function, so that the rows aren't kept through the wait.
 */
export function recordIssues(env: Env, projectId: string, signal: Signal, sent: Promise<{ failed: number }>, batches: Row[][]): Promise<void> {
  if (signal === 'metrics' || !batches.length || !issuesOn(env)) return Promise.resolve()
  return entriesFrom(projectId, signal === 'logs' ? 'logs' : 'spans', sent, batches)
    .then(flusher(env, projectId))
    .catch((e) => console.error(`issues ${projectId}: not recorded`, e))
}

const flusher = (env: Env, projectId: string) => (entries: Held[]) => (entries.length ? holdAndFlush(env, projectId, entries) : undefined)

async function entriesFrom(projectId: string, source: IssueSource, sent: Promise<{ failed: number }>, batches: Row[][]): Promise<Held[]> {
  if ((await sent).failed) return []
  await timer.sleep(0) // a turn of the event loop: the response goes first
  const entries = entriesOf(extractOccurrences(source, batches.length === 1 ? batches[0] : batches.flat()), Date.now())
  return Promise.all(entries.map(async ({ identity, ...e }) => ({ ...e, id: await issueId({ projectId, ...identity }) })))
}

async function holdAndFlush(env: Env, projectId: string, entries: Held[]) {
  const mine = held.add(projectId, entries, Date.now())
  entries.length = 0 // the wait below would keep the request's strings alive
  if (!mine) return
  await timer.sleep(mine.wait)
  const all = held.take(mine.window)
  if (!all.length) return
  if (!(await allowed(env.ISSUES_LIMIT, 'ISSUES_LIMIT', projectId))) {
    console.warn(`issues ${projectId}: over the write limit, ${all.length} issues dropped`)
    return
  }
  if (all.length > MAX_PER_FLUSH) console.warn(`issues ${projectId}: ${all.length - MAX_PER_FLUSH} of ${all.length} issues dropped from one flush`)
  const now = Date.now()
  const known = (fullUntil.get(projectId) ?? 0) > now
  const r = await saveIssues(env.DB, projectId, all.slice(0, MAX_PER_FLUSH), now, known)
  if (r.skipped && !known) {
    fullUntil.set(projectId, now + FULL_RECHECK_MS)
    console.warn(`issues ${projectId}: full, new issues are skipped`)
  }
}
