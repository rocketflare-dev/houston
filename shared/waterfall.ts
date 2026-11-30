// Trace waterfall layout: spans nested under their parents, in start order, on one time axis.
import { toMs } from './format.ts'
import { isError } from './signals.ts'

export type SpanLike = { span_id: string; parent_span_id?: string | null; ts: unknown; duration_ns?: unknown; status?: unknown; service?: unknown }

export type WaterfallRow<S extends SpanLike> = {
  span: S
  depth: number
  /** ms from the trace start */
  offset: number
  /** ms */
  duration: number
  children: number
  /** the span's parent id is set but no such span came back (still loading, or outside the window) */
  orphan: boolean
  /** an ERROR span somewhere under this one (collapsed rows still show it) */
  errorBelow: boolean
  /** with children: the stretches of this span no child covers (its self time), as offset/duration ms */
  gaps: { offset: number; duration: number }[]
}

export type Waterfall<S extends SpanLike> = { rows: WaterfallRow<S>[]; start: number; end: number; total: number; services: string[]; errors: number }

const durMs = (s: SpanLike) => {
  const n = Number(s.duration_ns)
  return Number.isFinite(n) && n > 0 ? n / 1e6 : 0
}

/**
 * Depth-first rows: roots (no parent, or a parent that isn't in the trace) in start order, each followed by its
 * children in start order. Duplicate span ids keep the first; a parent cycle can't loop (each span is placed once,
 * and spans only reachable through a cycle become roots).
 */
export function layoutWaterfall<S extends SpanLike>(spans: S[]): Waterfall<S> {
  const byId = new Map<string, S>()
  for (const s of spans) if (!byId.has(s.span_id)) byId.set(s.span_id, s)
  const list = [...byId.values()]
  const startOf = (s: S) => toMs(s.ts)
  const order = (a: S, b: S) => startOf(a) - startOf(b) || a.span_id.localeCompare(b.span_id)
  const kids = new Map<string, S[]>()
  const roots: S[] = []
  for (const s of list) {
    const p = s.parent_span_id
    if (p && p !== s.span_id && byId.has(p)) (kids.get(p) ?? kids.set(p, []).get(p)!).push(s)
    else roots.push(s)
  }
  for (const k of kids.values()) k.sort(order)
  roots.sort(order)

  const start = list.length ? Math.min(...list.map(startOf)) : 0
  const end = list.length ? Math.max(...list.map((s) => startOf(s) + durMs(s))) : 0
  const rows: WaterfallRow<S>[] = []
  const placed = new Set<string>()
  const visit = (s: S, depth: number): boolean => {
    placed.add(s.span_id)
    const row: WaterfallRow<S> = { span: s, depth, offset: startOf(s) - start, duration: durMs(s), children: 0, orphan: !!s.parent_span_id && !byId.has(s.parent_span_id), errorBelow: false, gaps: [] }
    rows.push(row)
    let err = false
    const covered: [number, number][] = []
    for (const c of kids.get(s.span_id) ?? []) {
      if (placed.has(c.span_id)) continue
      row.children++
      covered.push([startOf(c) - start, startOf(c) - start + durMs(c)])
      if (visit(c, depth + 1)) err = true
    }
    row.errorBelow = err
    if (row.children) row.gaps = selfGaps([row.offset, row.offset + row.duration], covered).map(([a, b]) => ({ offset: a, duration: b - a }))
    return err || isError('spans', s)
  }
  for (const r of roots) visit(r, 0)
  // spans only reachable through a parent cycle
  for (const s of list.sort(order)) if (!placed.has(s.span_id)) visit(s, 0)

  const services = [...new Set(list.map((s) => String(s.service ?? '')))].filter(Boolean)
  return { rows, start, end, total: Math.max(end - start, 0), services, errors: list.filter((s) => isError('spans', s)).length }
}

/** The parts of `span` that none of `kids` covers (kids are clipped to it). */
export function selfGaps(span: [number, number], kids: readonly [number, number][]): [number, number][] {
  const out: [number, number][] = []
  let at = span[0]
  for (const [s, e] of [...kids].sort((x, y) => x[0] - y[0])) {
    const a = Math.max(s, span[0])
    const b = Math.min(e, span[1])
    if (b <= a) continue
    if (a > at) out.push([at, a])
    at = Math.max(at, b)
  }
  if (span[1] > at) out.push([at, span[1]])
  return out
}

/** Rows left showing when the spans in `collapsed` hide their descendants. */
export function visibleRows<S extends SpanLike>(rows: WaterfallRow<S>[], collapsed: ReadonlySet<string>): WaterfallRow<S>[] {
  const out: WaterfallRow<S>[] = []
  let hideBelow = Infinity
  for (const r of rows) {
    if (r.depth > hideBelow) continue
    hideBelow = collapsed.has(r.span.span_id) && r.children ? r.depth : Infinity
    out.push(r)
  }
  return out
}

/** Bar position in percent of the axis, with a floor so zero-length spans still show. */
export function barBox(row: { offset: number; duration: number }, total: number, minPct = 0.25): { left: number; width: number } {
  if (!(total > 0)) return { left: 0, width: 100 }
  const left = Math.min(100, Math.max(0, (row.offset / total) * 100))
  const width = Math.max(minPct, Math.min(100 - left, (row.duration / total) * 100))
  return { left: Math.min(left, 100 - minPct), width }
}
