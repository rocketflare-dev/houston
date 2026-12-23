// The errors an isolate holds between flushes, per project: repeats of an issue fold into one entry, so it is written
// once per flush whatever its count. Plain data only (no promise, timer or binding lives here), because every request
// in the isolate touches it. Bounded in issues, and in text: an entry keeps its latest occurrence's only.
import { HOUR_MS, NAME_STORED_MAX } from '../../../shared/issues/api'
import type { IssueKind, IssueSource, Occurrence } from '../../../shared/issues/extract'
import { cut } from '../../../shared/issues/fingerprint'

/** How long a project's errors are gathered. Well inside the 30 s `waitUntil` allows after the response. */
export const HOLD_MS = 10_000
/** Past its flush by this much, a window's request must have been cancelled: the next one takes it over. */
export const OVERDUE_MS = 5_000
/** Occurrences older than this are skipped. */
export const MAX_AGE_MS = 30 * 86_400_000
/** Distinct issues held: more than a flush writes (MAX_PER_FLUSH), so that the choice has something to choose from. */
export const MAX_HELD = 100
export const MAX_HELD_TOTAL = 1_000
/** Versions and hours kept per issue, the latest ones: each is a row in the flush. */
export const MAX_VERSIONS_HELD = 3
export const MAX_HOURS_HELD = 3

type Latest = { ts: number; type?: string; title: string; culprit?: string; message: string; stack?: string; version?: string; source: IssueSource; traceId?: string; spanId?: string }

export type Entry = {
  service: string
  env: string | null
  kind: IssueKind
  count: number
  first: number
  latest: Latest
  /** the latest occurrence without a version */
  unversioned: number | null
  versions: Map<string, { first: number; last: number }>
  hours: Map<number, { logs: number; spans: number }>
}
export type Held = Entry & { id: string }

const name = (s: string) => cut(s, NAME_STORED_MAX)

/** An entry for one occurrence; one from the future (a wrong clock) is clamped to `now`. */
function entryOf(o: Occurrence, now: number): Entry {
  const ts = Math.min(o.ts, now)
  const version = o.version && name(o.version)
  return {
    service: name(o.service),
    env: o.env ? name(o.env) : null,
    kind: o.kind,
    count: 1,
    first: ts,
    latest: { ts, type: o.type, title: o.title, culprit: o.culprit, message: o.message, stack: o.stack, version, source: o.source, traceId: o.traceId, spanId: o.spanId },
    unversioned: version ? null : ts,
    versions: new Map(version ? [[version, { first: ts, last: ts }]] : []),
    hours: new Map([[ts - (ts % HOUR_MS), { logs: o.source === 'logs' ? 1 : 0, spans: o.source === 'spans' ? 1 : 0 }]]),
  }
}

/** Drops all but the `max` entries with the highest `rank`. */
function keep<K, V>(m: Map<K, V>, max: number, rank: (k: K, v: V) => number) {
  if (m.size <= max) return
  const drop = [...m].sort((a, b) => rank(...b) - rank(...a)).slice(max)
  for (const [k] of drop) m.delete(k)
}

/** Folds `b` into `a`, whichever came first. */
function fold(a: Entry, b: Entry) {
  a.count += b.count
  a.first = Math.min(a.first, b.first)
  if (b.latest.ts >= a.latest.ts) a.latest = b.latest
  if (b.unversioned !== null) a.unversioned = Math.max(a.unversioned ?? 0, b.unversioned)
  for (const [v, s] of b.versions) {
    const x = a.versions.get(v)
    a.versions.set(v, x ? { first: Math.min(x.first, s.first), last: Math.max(x.last, s.last) } : s)
  }
  for (const [h, n] of b.hours) {
    const x = a.hours.get(h)
    a.hours.set(h, x ? { logs: x.logs + n.logs, spans: x.spans + n.spans } : n)
  }
  keep(a.versions, MAX_VERSIONS_HELD, (_, s) => s.last)
  keep(a.hours, MAX_HOURS_HELD, (h) => h)
}

/** What is written first: exceptions before logs, then the most frequent. */
export const byRank = (a: Entry, b: Entry) => Number(b.kind === 'exception') - Number(a.kind === 'exception') || b.count - a.count

/** One request's occurrences as entries, one per issue: the top MAX_HELD, with the fingerprint for the id. */
export function entriesOf(occurrences: readonly Occurrence[], now: number): (Entry & { identity: Pick<Occurrence, 'service' | 'env' | 'fingerprint'> })[] {
  const all = new Map<string, ReturnType<typeof entriesOf>[number]>()
  for (const o of occurrences) {
    if (o.ts < now - MAX_AGE_MS) continue
    const key = JSON.stringify([o.service, o.env ?? null, o.fingerprint])
    const e = entryOf(o, now)
    const x = all.get(key)
    if (x) fold(x, e)
    else all.set(key, { ...e, identity: { service: o.service, env: o.env, fingerprint: o.fingerprint } })
  }
  return [...all.values()].sort(byRank).slice(0, MAX_HELD)
}

// a string cut from a longer one can keep the whole of it in memory: a round trip makes a copy
const own = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

/** A project's errors since `due - HOLD_MS`, to be written at `due` by the request that opened it. */
export type Window = { projectId: string; due: number; entries: Map<string, Held> }

export class HeldIssues {
  private windows = new Map<string, Window>()
  private total = 0

  /**
   * Takes a request's entries. Returns the window when this request is the one to flush it, `wait` ms from now: the
   * first of a window, or any that finds it overdue. The others get null and have nothing to wait for.
   */
  add(projectId: string, entries: readonly Held[], now: number): { window: Window; wait: number } | null {
    let w = this.windows.get(projectId)
    const mine = !w || now > w.due + OVERDUE_MS
    if (!w) this.windows.set(projectId, (w = { projectId, due: now + HOLD_MS, entries: new Map() }))
    else if (mine) w.due = now
    for (const e of entries) this.put(w, e)
    return mine ? { window: w, wait: Math.max(0, w.due - now) } : null
  }

  private put(w: Window, e: Held) {
    const x = w.entries.get(e.id)
    if (x) {
      const before = x.latest
      fold(x, e)
      if (x.latest !== before) x.latest = own(x.latest)
      return
    }
    if (w.entries.size >= MAX_HELD || this.total >= MAX_HELD_TOTAL) {
      // full: an exception still displaces the lowest log
      const last = [...w.entries.values()].sort(byRank).at(-1)
      if (e.kind !== 'exception' || last?.kind !== 'log') return
      w.entries.delete(last.id)
      this.total--
    }
    w.entries.set(e.id, { id: e.id, service: own(e.service), env: own(e.env), kind: e.kind, count: e.count, first: e.first, latest: own(e.latest), unversioned: e.unversioned, versions: new Map(own([...e.versions])), hours: e.hours })
    this.total++
  }

  /** Closes a window and returns its entries in rank order; nothing if another request has flushed it. */
  take(w: Window): Held[] {
    if (this.windows.get(w.projectId) !== w) return []
    this.windows.delete(w.projectId)
    this.total -= w.entries.size
    return [...w.entries.values()].sort(byRank)
  }

  clear() {
    this.windows.clear()
    this.total = 0
  }
}
