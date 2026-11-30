// The app-wide time range: what the URL says wins for that view (and is remembered), a URL without one uses the
// remembered range, and the remembered value is read back defensively (an old or hand-edited value falls back).
import { DURATION_RE, durationMs, MAX_WINDOW_MS, resolveRange, type TimeRange } from './ast.ts'

export const DEFAULT_RANGE: TimeRange = { last: '15m' }

/** localStorage key of the remembered range. */
export const RANGE_KEY = 'hs:range'

/** A range the query API accepts (1s–30d relative, or from < to within 30 days), copied; anything else null. */
export function validRange(r: unknown): TimeRange | null {
  if (!r || typeof r !== 'object') return null
  const o = r as Record<string, unknown>
  if ('last' in o) {
    const last = o.last
    if (typeof last !== 'string' || !DURATION_RE.test(last)) return null
    const ms = durationMs(last)
    return ms > 0 && ms <= MAX_WINDOW_MS ? { last } : null
  }
  const { from, to } = o
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null
  const f = from as number
  const t = to as number
  return f >= 0 && t > f && t - f <= MAX_WINDOW_MS ? { from: f, to: t } : null
}

/** The range a query string states (`from`+`to` before `last`), or null when it states none that parses. */
export function rangeFromSearch(search: string | URLSearchParams): TimeRange | null {
  const p = typeof search === 'string' ? new URLSearchParams(search) : search
  if (p.has('from') && p.has('to')) {
    const abs = validRange({ from: Number(p.get('from')), to: Number(p.get('to')) })
    if (abs) return abs
  }
  const last = p.get('last')
  return last ? validRange({ last }) : null
}

/** A query string (with or without `?`, returned without) with its range set to `r`, everything else kept. */
export function withRange(search: string, r: TimeRange): string {
  const p = new URLSearchParams(search)
  p.delete('last')
  p.delete('from')
  p.delete('to')
  if ('last' in r) p.set('last', r.last)
  else {
    p.set('from', String(r.from))
    p.set('to', String(r.to))
  }
  return p.toString()
}

export const sameRange = (a: TimeRange, b: TimeRange) =>
  'last' in a ? 'last' in b && a.last === b.last : 'from' in b && a.from === b.from && a.to === b.to

/** The stored form: versioned, so a later shape can be told apart. */
export const storeRange = (r: TimeRange) => JSON.stringify({ v: 1, range: r })

/** The remembered range from its stored form; missing, old, broken or out-of-bounds values give the default. */
export function parseStoredRange(raw: string | null | undefined): TimeRange {
  if (!raw) return DEFAULT_RANGE
  try {
    const o = JSON.parse(raw) as { v?: unknown; range?: unknown }
    return (o && o.v === 1 && validRange(o.range)) || DEFAULT_RANGE
  } catch {
    return DEFAULT_RANGE
  }
}

/**
 * The range a view shows: the URL's when it states one (a shared link, back/forward, a link from a monitor or the
 * CLI), else the remembered one. `remember` is the range to store (the URL's, when it differs); `fill` asks for the URL
 * to be rewritten with the range (replace), so the address bar is always a shareable link.
 */
export function pickRange(fromUrl: TimeRange | null, remembered: TimeRange): { range: TimeRange; remember: TimeRange | null; fill: boolean } {
  if (fromUrl) return { range: fromUrl, remember: sameRange(fromUrl, remembered) ? null : fromUrl, fill: false }
  return { range: remembered, remember: null, fill: true }
}

/** Longest window the Services API takes. */
export const SERVICES_MAX_MS = 7 * 86400_000

/**
 * The Services window (`?window=`, relative only) for a range: a relative range as it is (capped at 7d); an absolute
 * one can't be shown there, so null (the page uses its default and says so).
 */
export function servicesWindow(r: TimeRange): string | null {
  if (!('last' in r)) return null
  return durationMs(r.last) <= SERVICES_MAX_MS ? r.last : '7d'
}

/** `?window=` as Services reads it: a valid relative window up to 7d, else null. */
export function parseServicesWindow(w: string | null): string | null {
  if (!w || !DURATION_RE.test(w)) return null
  const ms = durationMs(w)
  return ms > 0 && ms <= SERVICES_MAX_MS ? w : null
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * The cube window's step for a window this long: ≤ 1 h → 1 min, ≤ 24 h → 5 min, longer → 1 h. The window is snapped
 * to it, and a result is cached for it (worker/lib/cube/app.ts), so a relative range keeps one cache key per step.
 */
export const windowStepMs = (lengthMs: number) => (lengthMs <= HOUR ? MINUTE : lengthMs <= 24 * HOUR ? 5 * MINUTE : HOUR)

/**
 * The step a snapped window was snapped to, from its snapped length: snapping adds under two steps, and the tiers'
 * steps divide each other, so the snapped length still names its tier.
 */
export const snappedStepMs = (w: { from: number; to: number }) => {
  const n = w.to - w.from
  return n <= HOUR + 2 * MINUTE ? MINUTE : n <= 24 * HOUR + 10 * MINUTE ? 5 * MINUTE : HOUR
}

/**
 * A window rounded out to its step (from down, to up, so it still covers the range asked for): the cube server's
 * window, so its result cache can hit within the step. The step is picked from the window's own length.
 */
export const snapWindow = (w: { from: number; to: number }) => {
  const step = windowStepMs(w.to - w.from)
  return { from: Math.floor(w.from / step) * step, to: Math.ceil(w.to / step) * step }
}

/** The window the cube server applies for a range at `now`, as ISO strings: a dashboard's `dateRangeHint` (it picks
 *  the charts' granularity). Snapped like the server's (snapWindow), so a relative range gives one hint per step. */
export function rangeHint(r: TimeRange, now: number): { from: string; to: string } {
  const w = snapWindow(resolveRange(r, now))
  return { from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() }
}

/** The X-Houston-Range header value: relative stays relative (the server resolves it per request, so a refresh moves on). */
export const rangeHeader = (r: TimeRange) => ('last' in r ? `last=${r.last}` : `from=${r.from}&to=${r.to}`)
