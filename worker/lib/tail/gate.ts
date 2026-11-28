// Whether ingest forwards a project's rows to its Tail object: only while someone is tailing. The object keeps
// `tail_state.tail_until` (epoch ms) in the future while it has sockets (refreshed by its alarm) and for TAIL_LINGER_MS
// after the last one closes, then sets it to 0; ingest reads it at most once per GATE_CACHE_MS per isolate and project.
import type { Row } from '../../../shared/otlp/validate'
import type { Signal } from '../../../shared/otlp/schema'
import type { TailSignal } from './protocol'

export const GATE_CACHE_MS = 10_000
/** How far ahead the object sets tail_until, and how often its alarm moves it on. */
export const TAIL_TTL_MS = 90_000
export const TAIL_REFRESH_MS = 30_000
/** After the last socket closes, ingest keeps forwarding this long, so a quick return starts with context. */
export const TAIL_LINGER_MS = 5 * 60_000

/** What the object writes and schedules: tail_until (0 = off), the next alarm (null = none), the linger's end. */
export type TailPlan = { tailUntil: number; alarmAt: number | null; lingerUntil: number | null }

/**
 * The object's state after its sockets change or its alarm fires. With sockets open: tail_until ahead by the TTL,
 * refreshed by the alarm. When the last one closes (`closing`): linger until now + TAIL_LINGER_MS, the alarm still
 * running. When the linger is over (or there was none): tail_until 0 and no alarm.
 */
export function planTail(open: number, lingerUntil: number | null, now: number, closing = false): TailPlan {
  if (open > 0) return { tailUntil: now + TAIL_TTL_MS, alarmAt: now + TAIL_REFRESH_MS, lingerUntil: null }
  const until = lingerUntil ?? (closing ? now + TAIL_LINGER_MS : null)
  if (until !== null && now < until) return { tailUntil: until, alarmAt: Math.min(until, now + TAIL_REFRESH_MS), lingerUntil: until }
  return { tailUntil: 0, alarmAt: null, lingerUntil: null }
}

type Db = Pick<D1Database, 'prepare'>

export function tailGate(cacheMs = GATE_CACHE_MS) {
  const cache = new Map<string, { until: number; checked: number }>()
  const lookups = new Map<string, Promise<number>>()
  /** True while the project has listeners (as of the last look, at most cacheMs ago). Never throws. */
  return async function tailing(db: Db, projectId: string, now = Date.now()): Promise<boolean> {
    const e = cache.get(projectId)
    if (e && now - e.checked < cacheMs) return e.until > now
    // one lookup per project at a time; a failed one counts as "not tailing" for the cache period
    let p = lookups.get(projectId)
    if (!p) {
      p = db
        .prepare('SELECT tail_until FROM tail_state WHERE project_id = ?')
        .bind(projectId)
        .first<{ tail_until: number }>()
        .then((r) => r?.tail_until ?? 0)
        .catch((err) => {
          console.error('tail gate', err)
          return 0
        })
        .finally(() => lookups.delete(projectId))
      lookups.set(projectId, p)
    }
    const until = await p
    cache.set(projectId, { until, checked: now })
    return until > now
  }
}

/** The per-isolate gate ingest uses. */
export const tailing = tailGate()

export const tailSignal = (s: Signal): TailSignal | null => (s === 'logs' ? 'logs' : s === 'traces' ? 'spans' : null)

/** Sets (or clears, with 0) a project's tail_until. */
export const setTailUntil = (db: Db, projectId: string, until: number, now = Date.now()) =>
  db
    .prepare('INSERT INTO tail_state (project_id, tail_until, updated_at) VALUES (?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET tail_until = excluded.tail_until, updated_at = excluded.updated_at')
    .bind(projectId, until, now)
    .run()

type TailStub = { ingest(signal: TailSignal, rows: Row[]): Promise<unknown> }
/** getByName = get(idFromName(projectId)): one object per project. */
export type TailEnv = { DB: Db; TAIL?: { getByName(name: string): TailStub } }

/**
 * After a request's rows are validated: hand them to the project's Tail object if someone is tailing. One call per
 * request; never throws (the tail must not fail or slow ingest; callers run this in waitUntil).
 */
export async function forwardToTail(env: TailEnv, projectId: string, signal: Signal, rows: Row[], gate = tailing): Promise<boolean> {
  const s = tailSignal(signal)
  if (!s || !rows.length || !env.TAIL) return false
  try {
    if (!(await gate(env.DB, projectId))) return false
    await env.TAIL.getByName(projectId).ingest(s, rows)
    return true
  } catch (e) {
    console.error(`tail forward ${signal} ${projectId}: ${rows.length} rows`, e)
    return false
  }
}
