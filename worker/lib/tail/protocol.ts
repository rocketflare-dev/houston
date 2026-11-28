// The tail's WebSocket protocol (JSON text frames; plus `ping` → `pong`, answered without waking the object).
//
// client → server
//   { type: 'filter', seq, query }  a query AST (querySchema; logs or spans; timeRange, limit and orderBy ignored, no
//                                   agg/groupBy). Replaces the socket's filter: matching buffered rows are replayed,
//                                   then live rows follow. Every reply about it carries its seq.
//   { type: 'ack', n }              the client has processed rows message n (cumulative)
// server → client
//   { type: 'ready', seq, signal, replayed }   filter accepted; `replayed` buffered rows are on their way
//   { type: 'rows', seq, n, signal, rows }     rows, oldest first; ack n. At most MAX_INFLIGHT unacked
//   { type: 'lagging', seq, on }               rows are being held because the client hasn't acked (on), or caught up
//   { type: 'dropped', seq, count, total }     held rows were dropped (the hold is capped)
//   { type: 'error', seq?, error, message? }   bad_message | too_large | invalid_query (with issues)
import { z } from 'zod'
import { querySchema, type Query } from '../../../shared/query/ast'

export type TailSignal = 'logs' | 'spans'
export const TAIL_SIGNALS: readonly TailSignal[] = ['logs', 'spans']

/** A client frame bigger than this is refused (a full AST is far smaller). */
export const MAX_CLIENT_FRAME = 64 * 1024

const clientSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('filter'), seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), query: z.unknown() }),
  z.object({ type: z.literal('ack'), n: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }),
])

/** What a tail filter keeps of the AST. */
export type TailQuery = Pick<Query, 'signal' | 'filters' | 'search'> & { signal: TailSignal }

export type ClientMessage = { type: 'filter'; seq: number; query: TailQuery } | { type: 'ack'; n: number }
export type ParseResult = { ok: true; msg: ClientMessage } | { ok: false; reply: string }

export const errorFrame = (error: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'error', error, ...extra })

export function parseClientMessage(raw: string | ArrayBuffer): ParseResult {
  if (typeof raw !== 'string') return { ok: false, reply: errorFrame('bad_message', { message: 'text frames only' }) }
  if (raw.length > MAX_CLIENT_FRAME) return { ok: false, reply: errorFrame('too_large') }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return { ok: false, reply: errorFrame('bad_message') }
  }
  const m = clientSchema.safeParse(data)
  if (!m.success) return { ok: false, reply: errorFrame('bad_message') }
  if (m.data.type === 'ack') return { ok: true, msg: m.data }
  const { seq } = m.data
  const invalid = (issues: { path: string; message: string }[]) => ({ ok: false as const, reply: errorFrame('invalid_query', { seq, issues }) })
  const q = querySchema.safeParse(m.data.query)
  if (!q.success) return invalid(q.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
  if (q.data.signal === 'metrics') return invalid([{ path: 'signal', message: 'the tail has logs and spans' }])
  if (q.data.agg || q.data.groupBy?.length) return invalid([{ path: 'agg', message: 'the tail shows events, not aggregates' }])
  return { ok: true, msg: { type: 'filter', seq, query: { signal: q.data.signal, filters: q.data.filters, ...(q.data.search && { search: q.data.search }) } } }
}

export type OutboxLimits = { maxRows: number; maxBytes: number; batchRows: number; batchBytes: number; maxInflight: number }
export const OUTBOX_LIMITS: OutboxLimits = { maxRows: 2000, maxBytes: 2 * 1024 * 1024, batchRows: 250, batchBytes: 256 * 1024, maxInflight: 4 }

/**
 * One socket's queue of row JSON waiting to go out. drain() coalesces it into rows messages while fewer than
 * maxInflight are unacked; past that rows are held (a `lagging` notice once), and when the hold is full the oldest
 * are dropped (a `dropped` notice with the next drain).
 */
export class Outbox {
  private q: string[] = []
  private head = 0
  private qBytes = 0
  private droppedNow = 0
  droppedTotal = 0
  /** rows messages sent (the last one's n) and the client's last ack */
  sent = 0
  acked = 0
  lagging = false

  constructor(
    public seq: number,
    public signal: TailSignal,
    readonly limits: OutboxLimits = OUTBOX_LIMITS,
  ) {}

  get pending() {
    return this.q.length - this.head
  }
  get inflight() {
    return this.sent - this.acked
  }

  /** A new filter: what was held for the old one goes. */
  reset(seq: number, signal: TailSignal) {
    this.q = []
    this.head = 0
    this.qBytes = 0
    this.droppedNow = 0
    this.droppedTotal = 0
    this.lagging = false
    this.seq = seq
    this.signal = signal
  }

  push(rows: string[]) {
    for (const r of rows) {
      this.q.push(r)
      this.qBytes += r.length
    }
    const { maxRows, maxBytes } = this.limits
    while (this.pending && (this.pending > maxRows || this.qBytes > maxBytes)) {
      this.qBytes -= this.q[this.head++].length
      this.droppedNow++
      this.droppedTotal++
    }
    if (this.head > 1024 && this.head * 2 > this.q.length) {
      this.q = this.q.slice(this.head)
      this.head = 0
    }
  }

  ack(n: number) {
    if (n > this.acked) this.acked = Math.min(n, this.sent)
  }

  /** Frames to send now. */
  drain(): string[] {
    const out: string[] = []
    const { seq, signal } = this
    if (this.droppedNow) {
      out.push(JSON.stringify({ type: 'dropped', seq, count: this.droppedNow, total: this.droppedTotal }))
      this.droppedNow = 0
    }
    const { batchRows, batchBytes, maxInflight } = this.limits
    while (this.pending && this.inflight < maxInflight) {
      const rows: string[] = []
      let bytes = 0
      while (this.pending && rows.length < batchRows && (!rows.length || bytes + this.q[this.head].length <= batchBytes)) {
        const r = this.q[this.head++]
        rows.push(r)
        bytes += r.length
        this.qBytes -= r.length
      }
      this.sent++
      out.push(`{"type":"rows","seq":${seq},"n":${this.sent},"signal":"${signal}","rows":[${rows.join(',')}]}`)
    }
    if (this.pending && !this.lagging) {
      this.lagging = true
      out.push(JSON.stringify({ type: 'lagging', seq, on: true }))
    } else if (!this.pending && this.lagging) {
      this.lagging = false
      out.push(JSON.stringify({ type: 'lagging', seq, on: false }))
    }
    if (!this.pending && this.head) {
      this.q = []
      this.head = 0
    }
    return out
  }
}
