import { describe, expect, it } from 'vitest'
import { extractOccurrences, MESSAGE_STORED_MAX, occurrenceOf, STACK_STORED_MAX } from './extract.ts'

const TS = '2026-12-01T10:00:00.000Z'
const T = Date.parse(TS)
type Row = Record<string, unknown>
const exc = (type: string, message: string, stack?: string) => ({ 'exception.type': type, 'exception.message': message, ...(stack && { 'exception.stacktrace': stack }) })
const log = (o: Row = {}): Row => ({ project_id: 'p1', ts: TS, service: 'checkout', env: 'production', severity_number: 17, trace_id: 't1', span_id: 's1', ...o })
const span = (o: Row = {}, e: Row = exc('CartError', 'cart 1 is empty')): Row => ({
  project_id: 'p1', ts: TS, service: 'checkout', env: 'production', trace_id: 't1', span_id: 's1', name: 'POST /cart', status: 'ERROR',
  events: [{ name: 'exception', ts: '2026-12-01T10:00:00.250Z', attributes: e }], ...o,
})

describe('occurrenceOf', () => {
  it('takes an exception log', () => {
    const stack = 'CartError: cart 1 is empty\n    at total (/app/src/cart.ts:1:1)'
    expect(occurrenceOf('logs', log({ service_version: 'v1', body: 'checkout failed', attributes: exc('CartError', 'cart 1 is empty', stack) }))).toEqual({
      service: 'checkout', env: 'production', kind: 'exception', type: 'CartError', source: 'logs', ts: T, traceId: 't1', spanId: 's1', version: 'v1',
      message: 'cart 1 is empty', stack, title: 'CartError: cart <n> is empty', culprit: 'total (cart.ts)', fingerprint: expect.any(String),
    })
  })

  it('takes an error log without one by its body', () => {
    const o = occurrenceOf('logs', log({ body: 'job 7 failed', trace_id: undefined, env: null }))
    expect(o).toMatchObject({ kind: 'log', message: 'job 7 failed', title: 'job <n> failed' })
    for (const k of ['type', 'stack', 'traceId', 'env', 'version']) expect(o).not.toHaveProperty(k)
  })

  it('takes a failed span by its last exception, at the time of the event', () => {
    const events = [{ name: 'exception', ts: TS, attributes: exc('Retry', 'x') }, { name: 'exception', ts: '2026-12-01T10:00:00.250Z', attributes: exc('CartError', 'y') }, { name: 'note', ts: TS }]
    expect(occurrenceOf('spans', span({ events }))).toMatchObject({ kind: 'exception', source: 'spans', type: 'CartError', ts: T + 250 })
  })

  it('skips what is no error', () => {
    expect(occurrenceOf('logs', log({ severity_number: 13, body: 'x', attributes: exc('E', 'x') }))).toBeUndefined()
    expect(occurrenceOf('logs', log())).toBeUndefined()
    expect(occurrenceOf('spans', span({ status: 'OK' }))).toBeUndefined()
    expect(occurrenceOf('spans', span({ events: undefined, status_message: '503' }))).toBeUndefined()
  })

  it('cuts the stored text, but fingerprints the whole stack', () => {
    const deps = Array.from({ length: 150 }, (_, i) => `    at dep${i} (/app/node_modules/some-dependency/lib/index.js:${i}:1)`).join('\n')
    const stack = (fn: string) => `Error: x\n${deps}\n    at ${fn} (/app/src/cart.ts:1:1)`
    expect(stack('total').indexOf('total')).toBeGreaterThan(STACK_STORED_MAX)
    const [a, b] = ['total', 'other'].map((fn) => occurrenceOf('logs', log({ attributes: exc('Error', 'é'.repeat(5_000), stack(fn)) }))!)
    expect(a.message).toHaveLength(MESSAGE_STORED_MAX)
    expect(a.stack).toHaveLength(STACK_STORED_MAX)
    expect(a.fingerprint).not.toBe(b.fingerprint)
  })

  it('takes malformed rows without throwing', () => {
    for (const v of [null, 1, 'x', [], [null], [1], {}, [{ name: 'exception' }], [{ name: 'exception', attributes: { 'exception.type': 5 } }]]) {
      expect(occurrenceOf('spans', span({ events: v }))).toBeUndefined()
      expect(occurrenceOf('logs', log({ attributes: v }))).toBeUndefined()
    }
    expect(occurrenceOf('logs', log({ body: 'x', ts: 'junk' }))).toBeUndefined()
    expect(occurrenceOf('logs', {})).toBeUndefined()
  })
})

describe('extractOccurrences', () => {
  it('counts an error on nested spans of a trace once', () => {
    const rows = [span({ span_id: 'c' }), span({ span_id: 'b' }), span({ span_id: 'a' }, exc('CartError', 'cart 2 is empty'))]
    expect(extractOccurrences('spans', rows).map((o) => o.spanId)).toEqual(['c'])
  })

  it('counts it again in another trace, service or env, and another error in the same trace', () => {
    const rows = [span(), span({ trace_id: 't2' }), span({ service: 'cart' }), span({ env: 'staging' }), span({}, exc('CartError', 'cart is locked'))]
    expect(extractOccurrences('spans', rows)).toHaveLength(rows.length)
  })

  it('drops a log beside an exception in its trace, in either order', () => {
    const error = log({ attributes: exc('CartError', 'x') })
    const plain = log({ body: 'request failed' })
    const elsewhere = log({ body: 'request failed', trace_id: 't2' })
    for (const rows of [[error, plain, elsewhere], [elsewhere, plain, error]])
      expect(extractOccurrences('logs', rows).map((o) => [o.kind, o.traceId]).sort()).toEqual([['exception', 't1'], ['log', 't2']])
  })

  it('keeps an error log whose trace only has a handled exception', () => {
    expect(extractOccurrences('logs', [log({ severity_number: 13, attributes: exc('Retry', 'x') }), log({ body: 'gave up' })]).map((o) => o.kind)).toEqual(['log'])
  })

  it('never deduplicates rows without a trace', () => {
    const o = { trace_id: undefined }
    expect(extractOccurrences('logs', [log({ ...o, body: 'x' }), log({ ...o, body: 'x' }), log({ ...o, attributes: exc('E', 'x') }), log({ ...o, attributes: exc('E', 'x') })])).toHaveLength(4)
  })

  it('gives a log, a span and the row read back the same fingerprint', () => {
    const e = exc('CartError', 'cart 1 is empty', 'CartError: x\n    at total (/app/src/cart.ts:1:1)')
    const [a] = extractOccurrences('logs', [log({ attributes: e, body: 'failed' })])
    const [b] = extractOccurrences('spans', [span({}, e)])
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(occurrenceOf('spans', { ...span({}, e), ts: T, env: null })?.fingerprint).toBe(b.fingerprint)
  })
})
