// Trace and span ids (lowercase hex, never all zero) and the W3C `traceparent` header.

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  do crypto.getRandomValues(buf)
  while (buf.every((b) => b === 0))
  let out = ''
  for (const b of buf) out += b.toString(16).padStart(2, '0')
  return out
}

/** A random 16-byte trace id as 32 lowercase hex characters. */
export const newTraceId = (): string => randomHex(16)
/** A random 8-byte span id as 16 lowercase hex characters. */
export const newSpanId = (): string => randomHex(8)

const TRACE_ID = /^[0-9a-f]{32}$/
const SPAN_ID = /^[0-9a-f]{16}$/

/** True for 32 lowercase hex characters, not all zero. */
export const isTraceId = (id: string): boolean => TRACE_ID.test(id) && !/^0+$/.test(id)
/** True for 16 lowercase hex characters, not all zero. */
export const isSpanId = (id: string): boolean => SPAN_ID.test(id) && !/^0+$/.test(id)

/** The two ids that place a span in a trace: what a child needs from its parent. */
export interface SpanContext {
  traceId: string
  spanId: string
}

/** `00-<trace>-<span>-<flags>` → its ids; null for anything malformed or all-zero. */
export function parseTraceparent(header: string | null | undefined): SpanContext | null {
  if (!header) return null
  const parts = header.trim().toLowerCase().split('-')
  if (parts.length < 4 || parts[0] === 'ff' || !/^[0-9a-f]{2}$/.test(parts[0])) return null
  const [, traceId, spanId] = parts
  return isTraceId(traceId) && isSpanId(spanId) ? { traceId, spanId } : null
}

/** The `traceparent` header for an outbound call (or a workflow payload) so the callee joins this trace. */
export function formatTraceparent(span: SpanContext): string {
  return `00-${span.traceId}-${span.spanId}-01`
}
