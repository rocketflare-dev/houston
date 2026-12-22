import { describe, expect, it } from 'vitest'
import { traceEvents } from './trace-events.ts'

const T = Date.parse('2026-11-28T10:00:00.000Z')
const at = (ms: number) => new Date(T + ms).toISOString()

describe('traceEvents', () => {
  it('merges span events and named logs in time order, with offsets and errors', () => {
    const spans = [{ span_id: 'a', events: [{ name: 'exception', ts: at(30), attributes: { k: 1 } }, { name: 'retry', ts: at(5) }] }, { span_id: 'b', events: null }]
    const logs = [
      { span_id: 'b', ts: at(10), event_name: 'order.placed', severity_number: 9, attributes: { 'user.id': 'u' } },
      { span_id: 'b', ts: at(20), event_name: 'payment.declined', severity_number: 17, body: 'Card declined' },
      { span_id: 'b', ts: at(12), body: 'a plain log', severity_number: 9 },
    ]
    const e = traceEvents(spans, logs, T)
    expect(e.map((x) => [x.name, x.spanId, x.offset, x.error, x.source])).toEqual([
      ['retry', 'a', 5, false, 'span'],
      ['order.placed', 'b', 10, false, 'log'],
      ['payment.declined', 'b', 20, true, 'log'],
      ['exception', 'a', 30, true, 'span'],
    ])
    expect(e[2].message).toBe('Card declined')
  })

  it('counts an event sent both ways once, but keeps repeats of one kind', () => {
    const spans = [{ span_id: 'a', events: [{ name: 'x', ts: at(1) }, { name: 'retry', ts: at(2) }, { name: 'retry', ts: at(2) }] }]
    const e = traceEvents(spans, [{ span_id: 'a', ts: at(1), event_name: 'x' }], T)
    expect(e.map((x) => [x.name, x.source])).toEqual([['x', 'log'], ['retry', 'span'], ['retry', 'span']])
  })

  it('skips an event without a usable time or a log without a span', () => {
    expect(traceEvents([{ span_id: 'a', events: [{ name: 'x' }, 'junk'] }], [{ ts: at(1), event_name: 'y' }], T)).toEqual([])
  })
})
