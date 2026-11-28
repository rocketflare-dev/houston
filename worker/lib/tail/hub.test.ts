import { describe, expect, it } from 'vitest'
import { Hub, REPLAY_MAX } from './hub'

const log = (i: number, service = 'api', severity = 'INFO') => ({ project_id: 'p1', ts: '2026-11-28T12:00:00.000Z', service, severity, severity_number: severity === 'ERROR' ? 17 : 9, body: `log ${i}` })
const span = (i: number) => ({ project_id: 'p1', ts: '2026-11-28T12:00:00.000Z', service: 'api', trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), name: `op ${i}`, kind: 'SERVER', duration_ns: 1000, status: 'OK' })

function socket() {
  const sent: Record<string, unknown>[] = []
  return { sent, send: (f: string) => void sent.push(JSON.parse(f)) }
}
const filter = (seq: number, query: Record<string, unknown>) => JSON.stringify({ type: 'filter', seq, query: { timeRange: { last: '5m' }, ...query } })
const bodies = (sent: Record<string, unknown>[]) => sent.filter((m) => m.type === 'rows').flatMap((m) => (m.rows as { body?: string; name?: string }[]).map((r) => r.body ?? r.name))

describe('Hub', () => {
  it('a new filter replays the matching buffered rows, then streams live matches', () => {
    const hub = new Hub()
    hub.ingest('logs', [log(1, 'api', 'ERROR'), log(2, 'web', 'ERROR'), log(3, 'api')], 1000)
    const s = socket()
    const c = hub.add(s.send)
    const saved = hub.message(c, filter(1, { signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'api' }] }), 1000)
    expect(saved).toEqual({ seq: 1, query: { signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'api' }] } })
    expect(s.sent[0]).toEqual({ type: 'ready', seq: 1, signal: 'logs', replayed: 2 })
    expect(bodies(s.sent)).toEqual(['log 1', 'log 3'])
    // rows go without project_id
    expect((s.sent[1].rows as Record<string, unknown>[])[0]).not.toHaveProperty('project_id')

    expect(hub.ingest('logs', [log(4, 'web'), log(5, 'api')], 2000)).toBe(true)
    hub.flush()
    expect(bodies(s.sent)).toEqual(['log 1', 'log 3', 'log 5'])
  })

  it('matches by signal: a spans filter sees no logs', () => {
    const hub = new Hub()
    const s = socket()
    const c = hub.add(s.send)
    hub.message(c, filter(1, { signal: 'spans', search: 'op' }), 0)
    expect(hub.ingest('logs', [log(1)], 0)).toBe(false)
    hub.ingest('spans', [span(1)], 0)
    hub.flush()
    expect(bodies(s.sent)).toEqual(['op 1'])
  })

  it('a socket without a filter gets nothing, but rows are still buffered for later', () => {
    const hub = new Hub()
    const s = socket()
    const c = hub.add(s.send)
    expect(hub.ingest('logs', [log(1)], 0)).toBe(false)
    hub.flush()
    expect(s.sent).toEqual([])
    hub.message(c, filter(1, { signal: 'logs' }), 0)
    expect(bodies(s.sent)).toEqual(['log 1'])
  })

  it('changing the filter replaces the stream and tags it with the new seq', () => {
    const hub = new Hub()
    hub.ingest('logs', [log(1, 'api'), log(2, 'web')], 0)
    const s = socket()
    const c = hub.add(s.send)
    hub.message(c, filter(1, { signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'api' }] }), 0)
    s.sent.length = 0
    hub.message(c, filter(2, { signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'web' }] }), 0)
    expect(s.sent.map((m) => [m.type, m.seq])).toEqual([
      ['ready', 2],
      ['rows', 2],
    ])
    expect(bodies(s.sent)).toEqual(['log 2'])
  })

  it('replays at most REPLAY_MAX rows, the newest', () => {
    const hub = new Hub()
    hub.ingest('logs', Array.from({ length: REPLAY_MAX + 10 }, (_, i) => log(i)), 0)
    const s = socket()
    hub.message(hub.add(s.send), filter(1, { signal: 'logs' }), 0)
    expect(s.sent[0]).toMatchObject({ replayed: REPLAY_MAX })
    expect(bodies(s.sent)[0]).toBe('log 10')
  })

  it('a slow client: frames wait for acks, then flow again', () => {
    const hub = new Hub(undefined, { maxRows: 100, maxBytes: 1e6, batchRows: 1, batchBytes: 1e6, maxInflight: 2 })
    const s = socket()
    const c = hub.add(s.send)
    hub.message(c, filter(1, { signal: 'logs' }), 0)
    hub.ingest('logs', [log(1), log(2), log(3)], 0)
    hub.flush()
    expect(s.sent.map((m) => m.type)).toEqual(['ready', 'rows', 'rows', 'lagging'])
    hub.message(c, JSON.stringify({ type: 'ack', n: 2 }), 0)
    expect(s.sent.slice(4).map((m) => [m.type, m.n ?? m.on])).toEqual([
      ['rows', 3],
      ['lagging', false],
    ])
  })

  it('bad frames get an error and leave the filter alone', () => {
    const hub = new Hub()
    const s = socket()
    const c = hub.add(s.send)
    hub.message(c, filter(1, { signal: 'logs' }), 0)
    expect(hub.message(c, filter(2, { signal: 'logs', filters: [{ field: 'service', op: 'gt', value: 1 }] }), 0)).toBeNull()
    expect(s.sent.at(-1)).toMatchObject({ type: 'error', error: 'invalid_query', seq: 2 })
    hub.ingest('logs', [log(1)], 0)
    hub.flush()
    expect(s.sent.at(-1)).toMatchObject({ type: 'rows', seq: 1 })
  })

  it('a client rebuilt from a saved filter (after hibernation) streams without a replay', () => {
    const hub = new Hub()
    hub.ingest('logs', [log(1)], 0)
    const s = socket()
    hub.add(s.send, { seq: 5, query: { signal: 'logs', filters: [], search: 'log' } })
    hub.flush()
    expect(s.sent).toEqual([])
    hub.ingest('logs', [log(2)], 0)
    hub.flush()
    expect(s.sent).toEqual([{ type: 'rows', seq: 5, n: 1, signal: 'logs', rows: [expect.objectContaining({ body: 'log 2' })] }])
  })

  it('removed clients get nothing; a send that throws is ignored', () => {
    const hub = new Hub()
    const a = socket()
    const ca = hub.add(a.send)
    hub.message(ca, filter(1, { signal: 'logs' }), 0)
    const cb = hub.add(() => {
      throw new Error('closed')
    })
    hub.message(cb, filter(1, { signal: 'logs' }), 0)
    hub.remove(ca)
    hub.ingest('logs', [log(1)], 0)
    expect(() => hub.flush()).not.toThrow()
    expect(bodies(a.sent)).toEqual([])
  })
})
