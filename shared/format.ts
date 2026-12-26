// Display formatting for the SPA: durations, counts, bytes, timestamps. Pure, so it's tested.

/** Span durations: ns → the largest unit that keeps it readable (`850 ns`, `12.3 µs`, `45.2 ms`, `2.35 s`, `1m 05s`). */
export function formatDuration(ns: number | null | undefined): string {
  if (ns == null || !Number.isFinite(ns)) return '–'
  const a = Math.abs(ns)
  if (a < 1e3) return `${Math.round(ns)} ns`
  if (a < 1e6) return `${trim(ns / 1e3)} µs`
  if (a < 1e9) return `${trim(ns / 1e6)} ms`
  if (a < 60e9) return `${trim(ns / 1e9)} s`
  const s = Math.round(ns / 1e9)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${sec}s`
}

/** Milliseconds, for axes and offsets. */
export const formatMs = (ms: number) => formatDuration(ms * 1e6)

/** Three significant figures, no trailing zeros. */
function trim(n: number): string {
  const a = Math.abs(n)
  const d = a >= 100 ? 0 : a >= 10 ? 1 : 2
  return String(Number(n.toFixed(d)))
}

/** 1234 → `1.23k`, 2_500_000 → `2.5M`; small numbers as they are (up to 3 decimals). */
export function formatCount(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–'
  const a = Math.abs(n)
  if (a >= 1e9) return `${trim(n / 1e9)}B`
  if (a >= 1e6) return `${trim(n / 1e6)}M`
  if (a >= 1e4) return `${trim(n / 1e3)}k`
  if (Number.isInteger(n)) return String(n)
  return String(Number(n.toFixed(a >= 1 ? 2 : 3)))
}

export const formatPercent = (r: number | null | undefined) => (r == null || !Number.isFinite(r) ? '–' : `${trim(r * 100)}%`)

/** USD with enough digits to tell small amounts apart: `$1,234`, `$12.30`, `$0.25`, `$0.0011`; `–` for none. */
export function formatUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–'
  const a = Math.abs(n)
  if (a === 0) return '$0'
  if (a < 1e-6) return '<$0.000001'
  // two significant digits below a dollar, never fewer than the cents
  const digits = a >= 999.5 ? 0 : a >= 0.1 ? 2 : 1 - Math.floor(Math.log10(a))
  const text = n.toFixed(digits)
  return `$${digits ? text : text.replace(/\B(?=(\d{3})+$)/g, ',')}`
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${trim(v)} ${units[i]}`
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** Local wall time: `HH:mm:ss.SSS`, with `YYYY-MM-DD ` in front when `date`. */
export function formatTime(ms: number, opts: { date?: boolean; millis?: boolean } = {}): string {
  const d = new Date(ms)
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${opts.millis === false ? '' : '.' + pad(d.getMilliseconds(), 3)}`
  return opts.date ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${t}` : t
}

/** `YYYY-MM-DDTHH:mm:ss` in local time, the value a `datetime-local` input takes. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** A `datetime-local` value (local time) → epoch ms, or NaN. */
export function fromLocalInput(v: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(v)
  if (!m) return NaN
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0).getTime()
}

/** Timestamps from the API: RFC3339 strings (ms) or epoch ms. */
export function toMs(v: unknown): number {
  if (typeof v === 'number') return v
  if (typeof v === 'string') return Date.parse(v)
  return NaN
}

/** How long ago (or, for a future time, how soon): `just now`, `42s ago`, `5m ago`, `3h ago`, `2d ago`, `in 40s`. */
export function formatAgo(ms: number, now = Date.now()): string {
  const d = now - ms
  const a = Math.abs(d)
  const n = a < 60_000 ? `${Math.round(a / 1000)}s` : a < 3_600_000 ? `${Math.floor(a / 60_000)}m` : a < 86_400_000 ? `${Math.floor(a / 3_600_000)}h` : `${Math.floor(a / 86_400_000)}d`
  if (a < 5000) return d >= 0 ? 'just now' : 'in a moment'
  return d >= 0 ? `${n} ago` : `in ${n}`
}
