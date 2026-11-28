import { describe, expect, it } from 'vitest'
import { MAX_CLIENT_FRAME, Outbox, parseClientMessage } from './protocol'

const limits = { maxRows: 6, maxBytes: 10_000, batchRows: 2, batchBytes: 10_000, maxInflight: 2 }
const frames = (o: Outbox) => o.drain().map((f) => JSON.parse(f))
const rows = (...ids: number[]) => ids.map((i) => JSON.stringify({ i }))

describe('parseClientMessage', () => {
  const filter = (query: unknown, seq = 1) => JSON.stringify({ type: 'filter', seq, query })
  const err = (raw: string | ArrayBuffer) => {
    const p = parseClientMessage(raw)
    return p.ok ? null : JSON.parse(p.reply)
  }

  it('takes a filter: the normalised AST, with only signal, filters and search', () => {
    const p = parseClientMessage(filter({ signal: 'logs', timeRange: { last: '5m' }, filters: [{ field: 'attr.http.route', op: 'eq', value: '/x' }], search: 'boom', limit: 5 }, 7))
    expect(p).toEqual({ ok: true, msg: { type: 'filter', seq: 7, query: { signal: 'logs', filters: [{ field: 'http_route', op: 'eq', value: '/x' }], search: 'boom' } } })
  })

  it('takes an ack', () => {
    expect(parseClientMessage('{"type":"ack","n":3}')).toEqual({ ok: true, msg: { type: 'ack', n: 3 } })
  })

  it('refuses bad frames', () => {
    expect(err('nope')).toMatchObject({ type: 'error', error: 'bad_message' })
    expect(err('{"type":"hello"}')).toMatchObject({ error: 'bad_message' })
    expect(err('{"type":"ack","n":-1}')).toMatchObject({ error: 'bad_message' })
    expect(err(new ArrayBuffer(4))).toMatchObject({ error: 'bad_message' })
    expect(err('x'.repeat(MAX_CLIENT_FRAME + 1))).toMatchObject({ error: 'too_large' })
  })

  it('refuses invalid queries, metrics and aggregates, with the seq and the issues', () => {
    expect(err(filter({ signal: 'logs', timeRange: { last: '5m' }, filters: [{ field: 'nope', op: 'exists' }] }, 4))).toMatchObject({
      error: 'invalid_query',
      seq: 4,
      issues: [{ path: 'filters.0.field' }],
    })
    expect(err(filter({ signal: 'metrics', timeRange: { last: '5m' } }))).toMatchObject({ error: 'invalid_query', issues: [{ path: 'signal' }] })
    expect(err(filter({ signal: 'logs', timeRange: { last: '5m' }, agg: { fn: 'count' }, groupBy: ['service'] }))).toMatchObject({ error: 'invalid_query', issues: [{ path: 'agg' }] })
  })
})

describe('Outbox', () => {
  it('coalesces rows into frames of at most batchRows, numbered for acks', () => {
    const o = new Outbox(3, 'logs', { ...limits, maxInflight: 10 })
    o.push(rows(1, 2, 3))
    expect(frames(o)).toEqual([
      { type: 'rows', seq: 3, n: 1, signal: 'logs', rows: [{ i: 1 }, { i: 2 }] },
      { type: 'rows', seq: 3, n: 2, signal: 'logs', rows: [{ i: 3 }] },
    ])
    expect(o.drain()).toEqual([])
  })

  it('splits by bytes too, never sending an empty frame', () => {
    const o = new Outbox(1, 'spans', { ...limits, batchRows: 100, batchBytes: 10, maxInflight: 10 })
    o.push(rows(1, 2))
    expect(frames(o).map((f) => f.rows.length)).toEqual([1, 1])
  })

  it('holds rows past maxInflight unacked frames, says it is lagging once, and resumes on ack', () => {
    const o = new Outbox(1, 'logs', limits)
    o.push(rows(1, 2, 3, 4, 5))
    const first = frames(o)
    expect(first.map((f) => f.type)).toEqual(['rows', 'rows', 'lagging'])
    expect(first[2]).toEqual({ type: 'lagging', seq: 1, on: true })
    o.push(rows(6, 7, 8))
    expect(frames(o)).toEqual([])
    o.ack(1)
    expect(frames(o).map((f) => f.type)).toEqual(['rows'])
    o.ack(3)
    const last = frames(o)
    expect(last.map((f) => f.type)).toEqual(['rows', 'lagging'])
    expect(last[1]).toEqual({ type: 'lagging', seq: 1, on: false })
    expect(o.pending).toBe(0)
  })

  it('drops the oldest held rows past the cap and says how many', () => {
    const o = new Outbox(1, 'logs', { ...limits, maxInflight: 0 })
    o.push(rows(1, 2, 3, 4, 5, 6, 7, 8))
    expect(o.pending).toBe(6)
    expect(frames(o)).toEqual([
      { type: 'dropped', seq: 1, count: 2, total: 2 },
      { type: 'lagging', seq: 1, on: true },
    ])
    o.push(rows(9))
    expect(frames(o)).toEqual([{ type: 'dropped', seq: 1, count: 1, total: 3 }])
  })

  it('an ack never counts frames that were not sent', () => {
    const o = new Outbox(1, 'logs', limits)
    o.ack(99)
    expect(o.inflight).toBe(0)
    o.push(rows(1, 2, 3, 4, 5))
    o.drain()
    expect(o.inflight).toBe(2)
  })

  it('reset (a new filter) forgets what was held and the counts, but not the frame numbers', () => {
    const o = new Outbox(1, 'logs', limits)
    o.push(rows(1, 2, 3, 4, 5, 6, 7))
    o.drain()
    o.reset(2, 'spans')
    expect(o.pending).toBe(0)
    expect(o.droppedTotal).toBe(0)
    o.ack(2)
    o.push(rows(8))
    expect(frames(o)).toEqual([{ type: 'rows', seq: 2, n: 3, signal: 'spans', rows: [{ i: 8 }] }])
  })
})
