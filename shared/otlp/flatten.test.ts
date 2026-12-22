import { describe, expect, it } from 'vitest'
import { create, toBinary } from '@bufbuild/protobuf'
import { decodeRequest } from './decode.ts'
import { anyValue, BODY_MAX, capWarnings, flatten, MAX_ATTRIBUTES, MAX_DEPTH, flattenLogs, flattenMetrics, flattenSpans, rfc3339, severityOf, UNKNOWN_SERVICE } from './flatten.ts'
import { STREAMS, type Signal } from './schema.ts'
import { validator } from './validate.ts'
import { ExportLogsServiceRequestSchema } from './gen/opentelemetry/proto/collector/logs/v1/logs_service_pb.ts'
import { ExportTraceServiceRequestSchema } from './gen/opentelemetry/proto/collector/trace/v1/trace_service_pb.ts'
import { ExportMetricsServiceRequestSchema } from './gen/opentelemetry/proto/collector/metrics/v1/metrics_service_pb.ts'
import sdkTraces from './fixtures/sdk-js-traces.json' with { type: 'json' }
import collectorLogs from './fixtures/collector-logs.json' with { type: 'json' }
import collectorMetrics from './fixtures/collector-metrics.json' with { type: 'json' }

const enc = new TextEncoder()
const fromJson = <S extends Signal>(s: S, fixture: unknown) => decodeRequest(s, 'json', enc.encode(JSON.stringify(fixture)))
const T0 = '2026-11-28T19:00:00.000Z'
const NOW = Date.parse('2026-11-28T20:00:00Z')

describe('flatten spans (JS SDK JSON)', () => {
  const rows = flattenSpans(fromJson('traces', sdkTraces), 'p1')

  it('gives one row per span with the hot columns', () => {
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      project_id: 'p1',
      ts: T0,
      service: 'checkout',
      service_version: '1.4.2',
      env: 'production',
      host: 'web-1',
      scope: '@opentelemetry/instrumentation-http',
      trace_id: '5b8efff798038103d269b633813fc60c',
      span_id: 'eee19b7ec3c1b174',
      name: 'GET /orders/:id',
      kind: 'SERVER',
      duration_ns: 12_345_678,
      status: 'ERROR',
      status_message: 'order is undefined',
      http_method: 'GET',
      http_route: '/orders/:id',
      http_status: 500,
    })
    expect(rows[0]).not.toHaveProperty('parent_span_id')
    expect(rows[1]).toMatchObject({ kind: 'CLIENT', parent_span_id: 'eee19b7ec3c1b174', status: 'UNSET', http_method: 'GET', http_status: 200 })
  })

  it('keeps everything else in resource and attributes, without the promoted keys', () => {
    expect(rows[0].resource).toEqual({ 'telemetry.sdk.language': 'nodejs', 'telemetry.sdk.name': 'opentelemetry', 'telemetry.sdk.version': '1.30.0', 'process.pid': 4242 })
    expect(rows[0].attributes).toEqual({ 'http.target': '/orders/17', 'net.peer.ip': '10.0.0.7' })
    expect(rows[1].attributes).toEqual({ 'url.full': 'https://inventory.internal/items/17' })
  })

  it('keeps events and links as arrays', () => {
    expect(rows[0].events).toEqual([{ ts: '2026-11-28T19:00:00.010Z', name: 'exception', attributes: { 'exception.type': 'TypeError', 'exception.message': 'order is undefined' } }])
    expect(rows[0]).not.toHaveProperty('links')
    expect(rows[1].links).toEqual([{ trace_id: '0af7651916cd43dd8448eb211c80319c', span_id: 'b7ad6b7169203331' }])
  })

  it('rows are valid for the stream', () => {
    const check = validator(STREAMS.traces.schema)
    for (const r of rows) expect(check(r)).toBeNull()
  })
})

describe('flatten logs (Collector JSON)', () => {
  const rows = flattenLogs(fromJson('logs', collectorLogs), 'p1', NOW)

  it('maps severity, body, ids and the new semconv names', () => {
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({
      ts: T0,
      service: 'billing',
      env: 'staging',
      severity: 'ERROR',
      severity_number: 17,
      severity_text: 'ERROR',
      body: 'charge failed: card declined',
      trace_id: '0af7651916cd43dd8448eb211c80319c',
      span_id: 'b7ad6b7169203331',
      http_method: 'POST',
      http_route: '/charges',
      http_status: 402,
      scope: 'io.opentelemetry.logback',
    })
    expect(rows[0].attributes).toEqual({ 'code.function': 'charge', retry: false, amount: 12.5 })
    expect(rows[0].resource).toEqual({ 'k8s.pod.name': 'billing-7d9f-abc', 'k8s.namespace.name': 'payments' })
  })

  it('falls back to the observed time, reads severity from text, and serialises structured bodies', () => {
    expect(rows[1]).toMatchObject({ ts: '2026-11-28T19:00:01.000Z', severity: 'WARN', severity_number: 13, severity_text: 'warning', body: '{"msg":"slow query","ms":812}' })
    expect(rows[1]).not.toHaveProperty('trace_id')
    expect(rows[1].attributes).toEqual({ tags: ['db', 'slow'] })
    expect(rows[2]).toMatchObject({ severity: 'DEBUG', severity_number: 5, body: 'cache hit' })
    expect(rows[2]).not.toHaveProperty('attributes')
  })

  it('rows are valid for the stream', () => {
    const check = validator(STREAMS.logs.schema)
    for (const r of rows) expect(check(r)).toBeNull()
  })
})

describe('flatten metrics (Collector JSON)', () => {
  const rows = flattenMetrics(fromJson('metrics', collectorMetrics), 'p1', NOW)
  const byName = (n: string) => rows.find((r) => r.name === n)!

  it('gives one row per data point, shaped by type', () => {
    expect(rows).toHaveLength(6)
    expect(byName('system.memory.usage')).toMatchObject({
      type: 'sum',
      value: 1073741824,
      temporality: 'CUMULATIVE',
      monotonic: false,
      unit: 'By',
      description: 'Bytes of memory in use.',
      start_ts: '2026-11-28T18:59:00.000Z',
      ts: T0,
      service: 'api',
      host: 'node-3',
      attributes: { state: 'used' },
    })
    expect(byName('process.cpu.utilization')).toMatchObject({ type: 'gauge', value: 0.25 })
    expect(byName('process.cpu.utilization')).not.toHaveProperty('temporality')
    expect(byName('http.server.request.duration')).toMatchObject({
      type: 'histogram',
      temporality: 'DELTA',
      count: 6,
      sum: 1.5,
      min: 0.05,
      max: 0.45,
      buckets: { bounds: [0.1, 0.25, 0.5], counts: [1, 3, 2, 0] },
      attributes: { 'http.request.method': 'GET', 'http.route': '/orders/:id' },
    })
    expect(byName('rpc.client.duration')).toMatchObject({
      type: 'exp_histogram',
      count: 4,
      sum: 10,
      buckets: { scale: 3, zero_count: 1, zero_threshold: 0, positive: { offset: 2, counts: [1, 2] }, negative: { offset: 0, counts: [] } },
    })
    expect(byName('queue.latency')).toMatchObject({ type: 'summary', count: 10, sum: 55.5, buckets: { quantiles: [{ q: 0.5, v: 4 }, { q: 0.99, v: 20 }] } })
  })

  it('leaves a NaN point for validation to refuse', () => {
    const check = validator(STREAMS.metrics.schema)
    expect(check(byName('broken.gauge'))).toMatch(/^value: /)
    for (const r of rows.filter((r) => r.name !== 'broken.gauge')) expect(check(r)).toBeNull()
  })
})

describe('protobuf round trip', () => {
  it('decodes to the same rows as the JSON form', () => {
    for (const [signal, fixture] of [['logs', collectorLogs], ['traces', sdkTraces], ['metrics', collectorMetrics]] as const) {
      const msg = fromJson(signal, fixture)
      const schema = { logs: ExportLogsServiceRequestSchema, traces: ExportTraceServiceRequestSchema, metrics: ExportMetricsServiceRequestSchema }[signal]
      const bin = toBinary(schema as typeof ExportLogsServiceRequestSchema, msg as never)
      const again = decodeRequest(signal, 'protobuf', bin)
      expect(flatten(signal, again, 'p1', NOW)).toEqual(flatten(signal, msg, 'p1', NOW))
    }
  })

  it('reads a message built directly (bytes ids, bigint times)', () => {
    const req = create(ExportTraceServiceRequestSchema, {
      resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: new Uint8Array(16).fill(1), spanId: new Uint8Array(8).fill(2), name: 'job', kind: 1, startTimeUnixNano: 1795892400000000000n, endTimeUnixNano: 1795892401000000000n }] }] }],
    })
    const [row] = flattenSpans(decodeRequest('traces', 'protobuf', toBinary(ExportTraceServiceRequestSchema, req)), 'p1')
    expect(row).toMatchObject({ service: UNKNOWN_SERVICE, trace_id: '01'.repeat(16), span_id: '02'.repeat(8), kind: 'INTERNAL', duration_ns: 1e9, ts: T0 })
    expect(validator(STREAMS.traces.schema)(row)).toBeNull()
  })
})

describe('details', () => {
  it('formats timestamps as RFC3339 UTC to the millisecond', () => {
    expect(rfc3339(1795892400123456789n)).toBe('2026-11-28T19:00:00.123Z')
    expect(rfc3339(10n ** 30n)).toBe('invalid')
  })

  it('maps severity numbers and texts', () => {
    expect(severityOf(9, '')).toEqual({ severity: 'INFO', severity_number: 9 })
    expect(severityOf(24, 'whatever')).toEqual({ severity: 'FATAL', severity_number: 24 })
    expect(severityOf(0, 'Error')).toEqual({ severity: 'ERROR', severity_number: 17 })
    expect(severityOf(0, 'loud')).toEqual({ severity: 'UNSPECIFIED', severity_number: 0 })
  })

  it('keeps big ints exact as strings and non-finite doubles as names', () => {
    expect(anyValue({ value: { case: 'intValue', value: 2n ** 60n } } as never)).toBe(String(2n ** 60n))
    expect(anyValue({ value: { case: 'doubleValue', value: Infinity } } as never)).toBe('Infinity')
    expect(anyValue({ value: { case: 'bytesValue', value: new Uint8Array([1, 2]) } } as never)).toBe('AQI=')
  })

  it('prefers the new semconv name and only promotes values that parse', () => {
    const req = fromJson('traces', {
      resourceSpans: [{ scopeSpans: [{ spans: [{
        traceId: '01'.repeat(16), spanId: '02'.repeat(8), name: 'x', startTimeUnixNano: '1795892400000000000',
        attributes: [
          { key: 'http.method', value: { stringValue: 'POST' } },
          { key: 'http.request.method', value: { stringValue: 'PUT' } },
          { key: 'http.status_code', value: { stringValue: 'oops' } },
          { key: 'deployment.environment', value: { stringValue: 'dev' } },
        ],
      }] }] }],
    })
    const [row] = flattenSpans(req, 'p1')
    expect(row).toMatchObject({ http_method: 'PUT', env: 'dev' })
    expect(row).not.toHaveProperty('http_status')
    expect(row.attributes).toEqual({ 'http.status_code': 'oops' })
  })

  it('names an event from the field, else from the attributes older senders use', () => {
    const attr = (key: string, v: string) => ({ key, value: { stringValue: v } })
    const one = (r: object) => flattenLogs(fromJson('logs', { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: '1795892400000000000', ...r }] }] }] }), 'p1')[0]
    expect(one({ attributes: [attr('event.name', 'a.b')] })).toMatchObject({ event_name: 'a.b' })
    expect(one({ attributes: [attr('event.name', 'a.b')] })).not.toHaveProperty('attributes')
    expect(one({ attributes: [attr('otel.event.name', 'c.d')] })).toMatchObject({ event_name: 'c.d' })
    // the field wins, and a different name in the attributes isn't lost
    expect(one({ eventName: 'x.y', attributes: [attr('event.name', 'a.b')] })).toMatchObject({ event_name: 'x.y', attributes: { 'event.name': 'a.b' } })
    expect(one({ body: { stringValue: 'plain' } })).not.toHaveProperty('event_name')
  })

  it('leaves event.name in a span’s attributes: spans have no such column', () => {
    const req = fromJson('traces', { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: '01'.repeat(16), spanId: '02'.repeat(8), name: 'x', startTimeUnixNano: '1795892400000000000', attributes: [{ key: 'event.name', value: { stringValue: 'a.b' } }] }] }] }] })
    expect(flattenSpans(req, 'p1')[0].attributes).toEqual({ 'event.name': 'a.b' })
  })

  it('cuts long bodies and records the full length', () => {
    const req = fromJson('logs', { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: '1795892400000000000', body: { stringValue: 'x'.repeat(BODY_MAX + 5) } }] }] }] })
    const [row] = flattenLogs(req, 'p1')
    expect((row.body as string).length).toBe(BODY_MAX)
    expect(row.attributes).toEqual({ 'houston.body_length': BODY_MAX + 5 })
  })

  it('leaves a span without ids or a start time for validation to refuse', () => {
    const req = fromJson('traces', { resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'a', startTimeUnixNano: '1795892400000000000' }, { traceId: '01'.repeat(16), spanId: '02'.repeat(8), name: 'b' }] }] }] })
    const check = validator(STREAMS.traces.schema)
    expect(flattenSpans(req, 'p1').map(check)).toEqual(['trace_id: missing', 'ts: missing'])
  })
})

describe('OTLP JSON quirks', () => {
  it('reads hex or base64 ids, snake_case names, enum names and unknown fields', () => {
    const req = fromJson('traces', {
      resource_spans: [{ scope_spans: [{ spans: [
        { trace_id: '01'.repeat(16), span_id: '02'.repeat(8), name: 'a', kind: 'SPAN_KIND_CONSUMER', start_time_unix_nano: 1795892400000000000, future_field: 1 },
        { traceId: btoa('\x01'.repeat(16)), spanId: btoa('\x02'.repeat(8)), name: 'b', startTimeUnixNano: '1795892400000000000' },
      ] }] }],
    })
    const rows = flattenSpans(req, 'p1')
    expect(rows.map((r) => [r.trace_id, r.span_id])).toEqual([['01'.repeat(16), '02'.repeat(8)], ['01'.repeat(16), '02'.repeat(8)]])
    expect(rows[0]).toMatchObject({ kind: 'CONSUMER', ts: T0 })
  })

  it('leaves attribute keys named like ids alone', () => {
    const req = fromJson('logs', { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: '1795892400000000000', attributes: [{ key: 'traceId', value: { stringValue: 'abcd' } }] }] }] }] })
    expect(flattenLogs(req, 'p1')[0].attributes).toEqual({ traceId: 'abcd' })
  })
})

describe('caps', () => {
  const nest = (d: number): unknown => (d === 0 ? { intValue: '1' } : { kvlistValue: { values: [{ key: 'k', value: nest(d - 1) }] } })
  const logs = (attributes: unknown[]) => fromJson('logs', { resourceLogs: [{ resource: { attributes }, scopeLogs: [{ logRecords: [{ timeUnixNano: '1795892400000000000', attributes }] }] }] })

  it('keeps the first MAX_ATTRIBUTES of each list and counts the rest, resource included', () => {
    const list = Array.from({ length: MAX_ATTRIBUTES + 10 }, (_, i) => ({ key: `a${i}`, value: { boolValue: true } }))
    const caps = { dropped: 0, cut: 0 }
    const [row] = flatten('logs', logs(list), 'p1', 0, caps)
    expect(Object.keys(row.attributes as object)).toHaveLength(MAX_ATTRIBUTES)
    expect(caps.dropped).toBe(20)
  })

  it('cuts containers nested past MAX_DEPTH to null and counts them', () => {
    const caps = { dropped: 0, cut: 0 }
    const [row] = flatten('logs', logs([{ key: 'deep', value: nest(MAX_DEPTH + 3) }]), 'p1', 0, caps)
    let v = (row.attributes as Record<string, unknown>).deep
    let depth = 0
    while (v && typeof v === 'object') {
      v = (v as { k: unknown }).k
      depth++
    }
    expect(depth).toBe(MAX_DEPTH)
    expect(v).toBeNull()
    expect(caps.cut).toBe(2) // the record's and the resource's
  })

  it('keeps a value exactly MAX_DEPTH deep whole', () => {
    const caps = { dropped: 0, cut: 0 }
    flatten('logs', logs([{ key: 'ok', value: nest(MAX_DEPTH) }]), 'p1', 0, caps)
    expect(caps).toEqual({ dropped: 0, cut: 0 })
  })

  it('warns only about what was taken', () => {
    expect(capWarnings({ dropped: 0, cut: 0 })).toEqual([])
    expect(capWarnings({ dropped: 3, cut: 1 })).toHaveLength(2)
  })
})
