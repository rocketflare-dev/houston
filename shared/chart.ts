// Histogram and series-chart maths: dense buckets from the API's sparse rows, stacking, nice axes, drag-to-zoom.
import { toMs } from './format.ts'

export type BucketRow = Record<string, unknown>
export type Series = { key: string; label: string; other?: boolean; none?: boolean; values: number[]; total: number }
export type Buckets = { starts: number[]; bucketMs: number; series: Series[] }

export const OTHER_KEY = '\u0000other'
export const NONE_KEY = '\u0000none'

/**
 * The API returns one row per non-empty (bucket, series). This fills every bucket of [from, to) with zeros and
 * gives one series per value of `field` (or one `value` series without it): the top-N `other` rows become one
 * series, rows where the field is absent another. Series are ordered by `order` when given, then by total, with
 * other and none last. With `gaps`, empty buckets are NaN instead of 0 (an average with no rows isn't zero).
 */
export function toBuckets(rows: BucketRow[], opts: { from: number; to: number; bucketSeconds: number; field?: string; order?: string[]; gaps?: boolean }): Buckets {
  const bucketMs = opts.bucketSeconds * 1000
  const first = Math.floor(opts.from / bucketMs) * bucketMs
  const starts: number[] = []
  for (let t = first; t < opts.to; t += bucketMs) starts.push(t)
  const by = new Map<string, Series>()
  for (const r of rows) {
    const i = Math.round((toMs(r.bucket) - first) / bucketMs)
    if (!(i >= 0 && i < starts.length)) continue
    const raw = opts.field ? r[opts.field] : 'value'
    const other = r.other === true
    const none = !other && raw == null
    const key = other ? OTHER_KEY : none ? NONE_KEY : String(raw)
    let s = by.get(key)
    if (!s) by.set(key, (s = { key, label: other ? 'other' : none ? '(none)' : String(raw), ...(other && { other }), ...(none && { none }), values: starts.map(() => (opts.gaps ? NaN : 0)), total: 0 }))
    const v = Number(r.value)
    if (Number.isFinite(v)) {
      s.values[i] = (Number.isNaN(s.values[i]) ? 0 : s.values[i]) + v
      s.total += v
    }
  }
  const rank = (s: Series) => (s.other ? 2 : s.none ? 1 : 0)
  const pos = (s: Series) => {
    const i = opts.order?.indexOf(s.key) ?? -1
    return i < 0 ? Infinity : i
  }
  const series = [...by.values()].sort((a, b) => rank(a) - rank(b) || pos(a) - pos(b) || b.total - a.total || a.label.localeCompare(b.label))
  return { starts, bucketMs, series }
}

/** Per bucket, the sum over all series (the height of a stacked bar). */
export const stackTotals = (b: Buckets) => b.starts.map((_, i) => b.series.reduce((a, s) => a + (s.values[i] || 0), 0))

/** The largest single value across all series (a line chart's top). */
export const seriesMax = (b: Buckets) => b.series.reduce((m, s) => s.values.reduce((x, v) => (v > x ? v : x), m), 0)

/** Evenly spaced round ticks from 0 that cover `max`: steps of 1, 2 or 5 × 10^n. Never empty. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1]
  const raw = max / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw)!
  const ticks: number[] = []
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Number(v.toPrecision(12)))
  return ticks
}

const TIME_STEPS = [1, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000)

/**
 * Time axis ticks in [from, to]: the smallest round step that gives at most `count`, on multiples of the step in
 * local time (`tzOffsetMs` = minutes east of UTC × 60 000, so hour ticks fall on local hours).
 */
export function timeTicks(from: number, to: number, count = 6, tzOffsetMs = 0): { step: number; ticks: number[] } {
  const span = Math.max(1, to - from)
  const step = TIME_STEPS.find((s) => span / s <= count) ?? TIME_STEPS[TIME_STEPS.length - 1]
  const ticks: number[] = []
  const start = Math.ceil((from + tzOffsetMs) / step) * step - tzOffsetMs
  for (let t = start; t <= to; t += step) ticks.push(t)
  return { step, ticks }
}

/** Local offset for timeTicks (Date#getTimezoneOffset is minutes *west*). */
export const localOffsetMs = (at = Date.now()) => -new Date(at).getTimezoneOffset() * 60_000

/**
 * A drag across a chart of `width` px showing [from, to): the new range, or null for a click or a sliver
 * (under `minPx`). Pixels are clamped to the chart; the range is whole seconds and at least one second.
 */
export function zoomRange(x0: number, x1: number, width: number, from: number, to: number, minPx = 4): { from: number; to: number } | null {
  if (!(width > 0) || Math.abs(x1 - x0) < minPx) return null
  const clamp = (x: number) => Math.min(width, Math.max(0, x))
  const at = (x: number) => from + (clamp(x) / width) * (to - from)
  const a = Math.floor(at(Math.min(x0, x1)) / 1000) * 1000
  const b = Math.ceil(at(Math.max(x0, x1)) / 1000) * 1000
  return { from: a, to: Math.max(b, a + 1000) }
}

/** Bars of a sparkline `width` × `height` px, one per value; empty ones are left out, any other is at least 1 px. */
export function sparkBars(values: readonly number[], width: number, height: number, maxBar = 8): { x: number; y: number; w: number; h: number }[] {
  const max = Math.max(0, ...values)
  const slot = Math.min(maxBar, width / Math.max(1, values.length))
  const w = Math.max(1, slot - (slot > 3 ? 1 : 0))
  // right-aligned: now is where the bars end
  const left = width - slot * values.length
  return values.flatMap((v, i) => {
    if (!(v > 0)) return []
    const h = Math.max(1, Math.round((v / max) * height))
    return [{ x: left + i * slot, y: height - h, w, h }]
  })
}

/** Whole px heights of requests by the hour in a chart `height` px tall: any request shows (1 px), and any failure (2 px). */
export function hourBars(hours: readonly { requests: number; errors: number }[], height: number): { total: number; failed: number }[] {
  const max = Math.max(0, ...hours.map((h) => h.requests))
  return hours.map(({ requests, errors }) => {
    if (!(requests > 0)) return { total: 0, failed: 0 }
    const failed = errors > 0 ? Math.max(2, Math.round((errors / max) * height)) : 0
    return { total: Math.max(1, failed, Math.round((requests / max) * height)), failed }
  })
}
