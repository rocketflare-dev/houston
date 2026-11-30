// The ts window a cube request is bounded by (pure). Taken from what its queries state (timeDimensions[].dateRange
// and compareDateRange, inDateRange filters on a `ts` member), else `?from&to` / `?last` (shared/query/range.ts), else
// the last 24 h. Rounded out to a step by its length (1 min to 1 h, snapWindow) so the result cache can hit within the
// step. Longer than 30 days is refused.
import { MAX_WINDOW_MS, resolveRange } from '../../../shared/query/ast'
import { rangeFromSearch, snapWindow } from '../../../shared/query/range'

export type Window = { from: number; to: number }

export const DEFAULT_WINDOW_MS = 86400_000
const DAY = 86400_000

export class WindowError extends Error {
  constructor(readonly code: 'window_too_large' | 'invalid_window', message: string) {
    super(message)
  }
}

const midnight = (ms: number) => Math.floor(ms / DAY) * DAY
const utc = (y: number, m: number, d = 1) => Date.UTC(y, m, d)

/**
 * A relative range as drizzle-cube resolves it (UTC; `last N days` includes today, ranges end at the end of their last
 * day): today, yesterday, tomorrow, this|last|next week|month|quarter|year, last 12 months, last N
 * days|weeks|months|quarters|years. `to` is exclusive. null when it isn't one.
 */
export function relativeRange(s: string, now: number): Window | null {
  const r = s.toLowerCase().trim()
  const d = new Date(now)
  const y = d.getUTCFullYear()
  const mo = d.getUTCMonth()
  const today = midnight(now)
  const monday = today - ((d.getUTCDay() + 6) % 7) * DAY
  const q0 = Math.floor(mo / 3) * 3
  const fixed: Record<string, () => Window> = {
    today: () => ({ from: today, to: today + DAY }),
    yesterday: () => ({ from: today - DAY, to: today }),
    tomorrow: () => ({ from: today + DAY, to: today + 2 * DAY }),
    'this week': () => ({ from: monday, to: monday + 7 * DAY }),
    'last week': () => ({ from: monday - 7 * DAY, to: monday }),
    'next week': () => ({ from: monday + 7 * DAY, to: monday + 14 * DAY }),
    'this month': () => ({ from: utc(y, mo), to: utc(y, mo + 1) }),
    'last month': () => ({ from: utc(y, mo - 1), to: utc(y, mo) }),
    'next month': () => ({ from: utc(y, mo + 1), to: utc(y, mo + 2) }),
    'this quarter': () => ({ from: utc(y, q0), to: utc(y, q0 + 3) }),
    'last quarter': () => ({ from: utc(y, q0 - 3), to: utc(y, q0) }),
    'next quarter': () => ({ from: utc(y, q0 + 3), to: utc(y, q0 + 6) }),
    'this year': () => ({ from: utc(y, 0), to: utc(y + 1, 0) }),
    'last year': () => ({ from: utc(y - 1, 0), to: utc(y, 0) }),
    'next year': () => ({ from: utc(y + 1, 0), to: utc(y + 2, 0) }),
    'last 12 months': () => ({ from: utc(y, mo - 11), to: today + DAY }),
  }
  if (Object.hasOwn(fixed, r)) return fixed[r]()
  const m = /^last\s+(\d+)\s+(day|week|month|quarter|year)s?$/.exec(r)
  if (!m) return null
  const n = Number(m[1])
  const from = {
    day: () => today - (n - 1) * DAY,
    week: () => today - (n * 7 - 1) * DAY,
    month: () => utc(y, mo - n + 1),
    quarter: () => utc(y, q0 - (n - 1) * 3),
    year: () => utc(y - n, 0),
  }[m[2] as 'day']()
  return { from, to: today + DAY }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** An absolute date: a date-only string is UTC midnight. NaN when it doesn't parse. */
function instant(v: unknown): number {
  if (typeof v === 'number') return v < 1e10 ? v * 1000 : v
  if (typeof v !== 'string' || !v.trim()) return NaN
  return Date.parse(DATE_ONLY.test(v.trim()) ? v.trim() + 'T00:00:00Z' : v)
}

/** A dateRange (string or [start, end]) as drizzle-cube reads it; a date-only end covers its whole day. */
export function dateRange(v: unknown, now: number): Window | null {
  if (Array.isArray(v) && v.length === 1) return dateRange(v[0], now)
  if (typeof v === 'string') {
    const rel = relativeRange(v, now)
    if (rel) return rel
    const t = instant(v)
    return Number.isFinite(t) ? { from: midnight(t), to: midnight(t) + DAY } : null
  }
  if (!Array.isArray(v) || v.length < 2) return null
  const from = instant(v[0])
  const end = instant(v[1])
  if (!Number.isFinite(from) || !Number.isFinite(end)) return null
  const to = typeof v[1] === 'string' && DATE_ONLY.test(v[1].trim()) ? end + DAY : end + 1
  return to > from ? { from, to } : null
}

type Q = { timeDimensions?: unknown; filters?: unknown }

/** Every range a query states for a time member, through and/or groups. */
export function stated(q: Q, now: number): Window[] {
  const out: Window[] = []
  const add = (w: Window | null) => void (w && out.push(w))
  if (Array.isArray(q.timeDimensions))
    for (const td of q.timeDimensions as { dateRange?: unknown; compareDateRange?: unknown }[]) {
      if (!td || typeof td !== 'object') continue
      add(dateRange(td.dateRange, now))
      if (Array.isArray(td.compareDateRange)) for (const r of td.compareDateRange) add(dateRange(r, now))
    }
  const walk = (f: unknown) => {
    if (!f || typeof f !== 'object') return
    const o = f as { and?: unknown; or?: unknown; member?: unknown; operator?: unknown; values?: unknown }
    for (const g of [o.and, o.or]) if (Array.isArray(g)) g.forEach(walk)
    if (o.operator === 'inDateRange' && typeof o.member === 'string' && /\.ts$/.test(o.member)) add(dateRange(o.values, now))
  }
  if (Array.isArray(q.filters)) q.filters.forEach(walk)
  return out
}

/**
 * The window for a request's queries (one, or a batch): the union of what they state, else the URL's range, else the
 * last 24 h; rounded out to its step (snapWindow). Throws WindowError when it is longer than 30 days.
 */
export function requestWindow(queries: unknown[], search: URLSearchParams, now: number): Window {
  const ranges = queries.flatMap((q) => (q && typeof q === 'object' ? stated(q as Q, now) : []))
  let w: Window
  if (ranges.length) w = { from: Math.min(...ranges.map((r) => r.from)), to: Math.max(...ranges.map((r) => r.to)) }
  else {
    const r = rangeFromSearch(search)
    w = r ? resolveRange(r, now) : { from: now - DEFAULT_WINDOW_MS, to: now }
  }
  // the range asked for is held to 30 days; snapping may add up to a step at each end
  if (w.to - w.from > MAX_WINDOW_MS) throw new WindowError('window_too_large', `This request spans ${Math.ceil((w.to - w.from) / DAY)} days.`)
  w = snapWindow(w)
  if (!(w.to > w.from)) throw new WindowError('invalid_window', 'the query states an empty time range')
  return w
}

type TimeDim = { dimension?: unknown; granularity?: unknown; dateRange?: unknown; fillMissingDates?: unknown }

/**
 * A query with the window as the dateRange of each time dimension that has a granularity, so drizzle-cube fills the
 * buckets with no rows (fillMissingDates, zeros) and a series that stops shows as zero rather than ending. A query
 * that states a range of its own, or none with a granularity, is returned as is; so is a multi-query's part.
 */
export function withWindowRange(q: unknown, w: Window): unknown {
  if (!q || typeof q !== 'object') return q
  const o = q as { queries?: unknown; timeDimensions?: unknown }
  if (Array.isArray(o.queries)) return { ...o, queries: o.queries.map((p) => withWindowRange(p, w)) }
  if (!Array.isArray(o.timeDimensions) || stated(o as Q, w.to).length) return q
  const range = [new Date(w.from).toISOString(), new Date(w.to - 1).toISOString()] // inclusive end: dateRange() adds 1 ms back
  return {
    ...o,
    timeDimensions: (o.timeDimensions as TimeDim[]).map((td) =>
      td && typeof td === 'object' && td.granularity ? { ...td, dateRange: range, fillMissingDates: td.fillMissingDates ?? true } : td,
    ),
  }
}
