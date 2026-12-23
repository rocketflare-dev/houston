// Flattened logs and spans rows (shared/otlp/flatten.ts) to the errors in them, one occurrence per error. Ingest takes a
// request's rows; the SPA takes one row it shows, and gets the same fingerprint.
import { toMs } from '../format.ts'
import { UNKNOWN_SERVICE } from '../otlp/flatten.ts'
import { isError } from '../signals.ts'
import { cut, exceptionFingerprint, logFingerprint, type Fingerprint } from './fingerprint.ts'

type Row = Record<string, unknown>

export type IssueKind = 'exception' | 'log'
export type IssueSource = 'logs' | 'spans'

export type Occurrence = Fingerprint & {
  service: string
  /** exactly as sent; absent when the row has none */
  env?: string
  kind: IssueKind
  /** the exception's type as sent; absent for a log */
  type?: string
  source: IssueSource
  /** epoch ms: the exception event's own time on a span */
  ts: number
  traceId?: string
  spanId?: string
  version?: string
  /** as sent, cut to MESSAGE_STORED_MAX */
  message: string
  /** as sent, cut to STACK_STORED_MAX (the fingerprint is taken before the cut) */
  stack?: string
}

export const MESSAGE_STORED_MAX = 1_000
export const STACK_STORED_MAX = 8_192

const object = (v: unknown): Row | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : undefined)
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined)

type Exception = { type?: string; message?: string; stack?: string }

function exceptionOf(attributes: unknown): Exception | undefined {
  const a = object(attributes)
  const e = { type: str(a?.['exception.type']), message: str(a?.['exception.message']), stack: str(a?.['exception.stacktrace']) }
  return e.type || e.message || e.stack ? e : undefined
}

/** The last exception recorded on a span: earlier ones may have been handled, the last goes with its ERROR status. */
function spanException(row: Row): { exception: Exception; ts: unknown } | undefined {
  const events = Array.isArray(row.events) ? row.events : []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = object(events[i])
    const exception = e?.name === 'exception' ? exceptionOf(e.attributes) : undefined
    if (exception) return { exception, ts: e!.ts }
  }
}

/** The error in one row, if it is one: an ERROR or FATAL log, or an ERROR span with an `exception` event. */
export function occurrenceOf(source: IssueSource, row: Row): Occurrence | undefined {
  if (!isError(source, row)) return
  const span = source === 'spans' ? spanException(row) : undefined
  const exception = source === 'spans' ? span?.exception : exceptionOf(row.attributes)
  const body = source === 'logs' ? str(row.body) : undefined
  if (!exception && !body) return
  const at = toMs(span?.ts)
  const ts = Number.isFinite(at) ? at : toMs(row.ts)
  if (!Number.isFinite(ts)) return
  const env = str(row.env)
  const traceId = str(row.trace_id)
  const spanId = str(row.span_id)
  const version = str(row.service_version)
  const base = { service: str(row.service) ?? UNKNOWN_SERVICE, ...(env && { env }), source, ts, ...(traceId && { traceId }), ...(spanId && { spanId }), ...(version && { version }) }
  if (!exception) return { ...base, kind: 'log', message: cut(body!, MESSAGE_STORED_MAX), ...logFingerprint(body!) }
  const message = exception.message ?? body ?? str(row.status_message) ?? ''
  return {
    ...base,
    kind: 'exception',
    type: cut(exception.type ?? 'Error', 200),
    message: cut(message, MESSAGE_STORED_MAX),
    ...(exception.stack && { stack: cut(exception.stack, STACK_STORED_MAX) }),
    ...exceptionFingerprint({ ...exception, message }),
  }
}

/**
 * The errors in one request's rows. An error passing up through a trace's spans counts once (same trace, service, env
 * and fingerprint), and a log without an exception is dropped when its trace has an exception here: it reports the same
 * failure. Rows without a trace id can't be tied to each other, so all of them count.
 */
export function extractOccurrences(source: IssueSource, rows: readonly Row[]): Occurrence[] {
  const all = rows.map((r) => occurrenceOf(source, r)).filter((o) => o !== undefined)
  const withException = new Set(all.filter((o) => o.kind === 'exception' && o.traceId).map((o) => o.traceId))
  const seen = new Set<string>()
  return all.filter((o) => {
    if (!o.traceId) return true
    if (o.kind === 'log' && withException.has(o.traceId)) return false
    const key = JSON.stringify([o.traceId, o.service, o.env ?? null, o.fingerprint])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
