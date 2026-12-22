// What happened inside a trace's spans, at a point in time: span events and named log records (events), as one list for
// the waterfall's ticks and the span drawer.
import { toMs } from './format.ts'
import { isError } from './signals.ts'

type Row = Record<string, unknown>

export type TraceEvent = {
  spanId: string
  name: string
  /** epoch ms */
  at: number
  /** ms from `start` */
  offset: number
  error: boolean
  /** `log`: a log record with an event name; `span`: recorded on the span itself */
  source: 'span' | 'log'
  message?: string
  attributes: unknown
}

const objects = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x): x is Row => !!x && typeof x === 'object') : [])

/**
 * Events of `spans` (their own, plus the named records among `logs`), in time order, offsets from `start`. An SDK can
 * send the same event both ways: a second one with the span, name and millisecond of another is dropped, the log's kept.
 */
export function traceEvents(spans: readonly Row[], logs: readonly Row[], start: number): TraceEvent[] {
  const out: TraceEvent[] = []
  const seen = new Set<string>()
  const add = (e: Omit<TraceEvent, 'offset'>) => {
    const key = JSON.stringify([e.spanId, e.name, e.at])
    if (!Number.isFinite(e.at) || (e.source === 'span' && seen.has(key))) return
    if (e.source === 'log') seen.add(key)
    out.push({ ...e, offset: e.at - start })
  }
  for (const l of logs)
    if (typeof l.event_name === 'string' && l.event_name && typeof l.span_id === 'string')
      add({ spanId: l.span_id, name: l.event_name, at: toMs(l.ts), error: isError('logs', l), source: 'log', ...(typeof l.body === 'string' && l.body && { message: l.body }), attributes: l.attributes })
  for (const s of spans)
    for (const e of objects(s.events)) {
      const name = String(e.name ?? '')
      add({ spanId: String(s.span_id), name, at: toMs(e.ts), error: name === 'exception', source: 'span', attributes: e.attributes })
    }
  return out.sort((a, b) => a.at - b.at)
}
