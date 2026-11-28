import { beforeEach, describe, expect, it, vi } from 'vitest'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { createKey, revokeKey } from './api-keys'
import worker from '../index'
import { exporter, testEnv, type TestEnv } from './test-app'
import { MAX_BODY } from './otlp-body'
import { utcDay } from './ingest-stats'
import { jsonBytes, MAX_BATCH_BYTES } from '../../shared/otlp/batch'
import { decodeRequest } from '../../shared/otlp/decode'
import { ExportTraceServiceRequestSchema, ExportTraceServiceResponseSchema } from '../../shared/otlp/gen/opentelemetry/proto/collector/trace/v1/trace_service_pb'
import { ExportLogsServiceRequestSchema } from '../../shared/otlp/gen/opentelemetry/proto/collector/logs/v1/logs_service_pb'
import sdkTraces from '../../shared/otlp/fixtures/sdk-js-traces.json'
import collectorLogs from '../../shared/otlp/fixtures/collector-logs.json'
import collectorMetrics from '../../shared/otlp/fixtures/collector-metrics.json'

let t: TestEnv
let post: ReturnType<typeof exporter>
let key: string

const JSON_CT = { 'content-type': 'application/json' }
const PB_CT = { 'content-type': 'application/x-protobuf' }
const auth = () => ({ authorization: `Bearer ${key}` })
const gzip = async (data: string | Uint8Array) =>
  new Uint8Array(await new Response(new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
const stats = () => t.sqlite.prepare('SELECT * FROM ingest_stats ORDER BY signal').all() as Record<string, number | string>[]
const tracesPb = () => toBinary(ExportTraceServiceRequestSchema, decodeRequest('traces', 'json', new TextEncoder().encode(JSON.stringify(sdkTraces))))

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  key = (await createKey(t.env.DB, 'p1', 'ingest')).key
  post = exporter(t)
})

describe('ingest auth', () => {
  it('refuses missing, unknown and revoked keys with 401', async () => {
    const body = JSON.stringify(collectorLogs)
    expect((await post('/v1/logs', { headers: JSON_CT, body })).status).toBe(401)
    expect((await post('/v1/logs', { headers: { ...JSON_CT, authorization: 'Bearer hs_' + 'a'.repeat(43) }, body })).status).toBe(401)
    const k = await createKey(t.env.DB, 'p1', 'old')
    await revokeKey(t.env.DB, 'p1', k.id)
    const res = await post('/v1/logs', { headers: { ...JSON_CT, 'x-api-key': k.key }, body })
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ code: 16 })
    expect(t.streams.LOGS.sent).toEqual([])
    expect(stats()).toEqual([])
  })

  it('takes the key as a bearer token or x-api-key', async () => {
    const body = JSON.stringify(collectorLogs)
    expect((await post('/v1/logs', { headers: { ...JSON_CT, authorization: `Bearer ${key}` }, body })).status).toBe(200)
    expect((await post('/v1/logs', { headers: { ...JSON_CT, 'x-api-key': key }, body })).status).toBe(200)
    expect(t.streams.LOGS.sent).toHaveLength(2)
  })
})

/** Holds the logs send open until the response is in; says which finished first. */
async function raceSend() {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let sendDone = false
  const orig = t.streams.LOGS.send.bind(t.streams.LOGS)
  t.streams.LOGS.send = async (rows) => {
    await Promise.race([gate, new Promise((r) => setTimeout(r, 50))])
    sendDone = true
    return orig(rows)
  }
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  const req = new Request('http://localhost:5299/v1/logs', { method: 'POST', headers: { ...JSON_CT, ...auth() }, body: JSON.stringify(collectorLogs) })
  const res = await worker.fetch(req as Parameters<typeof worker.fetch>[0], t.env, ctx)
  const answeredFirst = !sendDone
  release()
  await Promise.all(pending)
  t.streams.LOGS.send = orig
  return { answeredFirst, status: res.status }
}

describe('ingest', () => {
  it('JSON logs: 200 with an empty response, rows on the logs stream for the key’s project', async () => {
    const res = await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body: JSON.stringify(collectorLogs) })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(await res.json()).toEqual({})
    const rows = t.streams.LOGS.sent.flat() as Record<string, unknown>[]
    expect(rows).toHaveLength(3)
    expect(rows.every((r) => r.project_id === 'p1')).toBe(true)
    expect(t.streams.SPANS.sent).toEqual([])
  })

  it('protobuf traces: a protobuf response, rows on the spans stream', async () => {
    const res = await post('/v1/traces', { headers: { ...PB_CT, ...auth() }, body: tracesPb() })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-protobuf')
    const msg = fromBinary(ExportTraceServiceResponseSchema, new Uint8Array(await res.arrayBuffer()))
    expect(msg.partialSuccess).toBeUndefined()
    expect(t.streams.SPANS.sent.flat()).toHaveLength(2)
  })

  it('gzip JSON metrics with a bad point: partial success with the rejected count', async () => {
    const res = await post('/v1/metrics', { headers: { ...JSON_CT, ...auth(), 'content-encoding': 'gzip' }, body: await gzip(JSON.stringify(collectorMetrics)) })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { partialSuccess: { rejectedDataPoints: string; errorMessage: string } }
    expect(Number(body.partialSuccess.rejectedDataPoints)).toBe(1)
    expect(body.partialSuccess.errorMessage).toContain('value')
    expect(t.streams.METRICS.sent.flat()).toHaveLength(5)
  })

  it('gzip protobuf works too', async () => {
    const res = await post('/v1/traces', { headers: { ...PB_CT, ...auth(), 'content-encoding': 'gzip' }, body: await gzip(tracesPb()) })
    expect(res.status).toBe(200)
    expect(t.streams.SPANS.sent.flat()).toHaveLength(2)
  })

  it('stamps ingest_stats once per request, adding up through the day', async () => {
    const body = JSON.stringify(collectorMetrics)
    await post('/v1/metrics', { headers: { ...JSON_CT, ...auth() }, body })
    await post('/v1/metrics', { headers: { ...JSON_CT, ...auth() }, body })
    const pb = tracesPb()
    await post('/v1/traces', { headers: { ...PB_CT, ...auth() }, body: pb })
    const [metrics, traces] = stats()
    expect(metrics).toMatchObject({ project_id: 'p1', signal: 'metrics', day: utcDay(Date.now()), requests: 2, accepted: 10, rejected: 2, failed: 0, bytes: 2 * new TextEncoder().encode(body).length })
    expect(metrics.sent_bytes).toBe(2 * jsonBytes(t.streams.METRICS.sent[0]))
    expect(traces).toMatchObject({ signal: 'traces', requests: 1, accepted: 2, rejected: 0, bytes: pb.length })
  })

  it('await mode: answers 503 with Retry-After when the stream fails, and counts the rows as failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    t.env.INGEST_MODE = 'await'
    t.streams.LOGS.fail = true
    const res = await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body: JSON.stringify(collectorLogs) })
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/)
    expect(await res.json()).toMatchObject({ code: 14 })
    expect(stats()[0]).toMatchObject({ requests: 1, accepted: 0, failed: 3 })
    const pb = await post('/v1/traces', { headers: { ...PB_CT, ...auth() }, body: tracesPb() })
    expect(pb.status).toBe(200) // other streams unaffected
  })

  it('await mode: sends before answering', async () => {
    t.env.INGEST_MODE = 'await'
    const { answeredFirst } = await raceSend()
    expect(answeredFirst).toBe(false)
  })

  it('fire-and-forget (default, and for unknown values): answers before the send finishes', async () => {
    for (const mode of [undefined, 'bogus', 'fire-and-forget']) {
      t.env.INGEST_MODE = mode as string
      const { answeredFirst, status } = await raceSend()
      expect(answeredFirst).toBe(true)
      expect(status).toBe(200)
    }
  })

  it('fire-and-forget: a failed send still answers 200, is logged and counted as failed', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.streams.LOGS.fail = true
    const res = await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body: JSON.stringify(collectorLogs) })
    expect(res.status).toBe(200)
    expect(err).toHaveBeenCalled()
    expect(stats()[0]).toMatchObject({ requests: 1, accepted: 0, failed: 3 })
  })

  it('a send that throws synchronously, or a missing binding, is logged with context and counted as failed', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const body = JSON.stringify(collectorLogs)
    for (const mode of ['fire-and-forget', 'await']) {
      t.env.INGEST_MODE = mode
      t.streams.LOGS.send = () => {
        throw new Error('binding proxy gone')
      }
      const res = await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body })
      expect(res.status).toBe(mode === 'await' ? 503 : 200)
      ;(t.env as unknown as Record<string, unknown>).LOGS = undefined
      expect((await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body })).status).toBe(mode === 'await' ? 503 : 200)
      ;(t.env as unknown as Record<string, unknown>).LOGS = t.streams.LOGS
    }
    expect(stats()[0]).toMatchObject({ requests: 4, accepted: 0, failed: 12 })
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/ingest logs p1: send of 3 rows to LOGS failed/), expect.anything())
  })

  it('splits a big request into sends of 5 MB or less', async () => {
    const records = Array.from({ length: 6000 }, (_, i) => ({ timeUnixNano: 1795892400000000000n + BigInt(i), severityNumber: 9, body: { value: { case: 'stringValue' as const, value: 'x'.repeat(1000) } } }))
    const body = toBinary(ExportLogsServiceRequestSchema, create(ExportLogsServiceRequestSchema, { resourceLogs: [{ scopeLogs: [{ logRecords: records }] }] }))
    const res = await post('/v1/logs', { headers: { ...PB_CT, ...auth() }, body })
    expect(res.status).toBe(200)
    const sent = t.streams.LOGS.sent
    expect(sent.length).toBeGreaterThan(1)
    expect(sent.flat()).toHaveLength(6000)
    for (const b of sent) expect(jsonBytes(b)).toBeLessThanOrEqual(MAX_BATCH_BYTES)
  })

  it('an empty request is a success with nothing sent', async () => {
    const res = await post('/v1/traces', { headers: { ...JSON_CT, ...auth() }, body: '{}' })
    expect(res.status).toBe(200)
    expect(t.streams.SPANS.sent).toEqual([])
  })
})

describe('ingest errors', () => {
  it('415 for other content types and encodings', async () => {
    expect((await post('/v1/logs', { headers: { 'content-type': 'text/plain', ...auth() }, body: 'hi' })).status).toBe(415)
    expect((await post('/v1/logs', { headers: { ...JSON_CT, ...auth(), 'content-encoding': 'br' }, body: '{}' })).status).toBe(415)
  })

  it('400 with a Status body for bodies that do not decode', async () => {
    const res = await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body: '{"resourceLogs": 5}' })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 3, message: expect.any(String) })
    expect((await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body: 'not json' })).status).toBe(400)
    const pb = await post('/v1/logs', { headers: { ...PB_CT, ...auth() }, body: new Uint8Array([0x0a, 0xff, 0xff]) })
    expect(pb.status).toBe(400)
    expect(pb.headers.get('content-type')).toBe('application/x-protobuf')
    expect((await post('/v1/logs', { headers: { ...JSON_CT, ...auth(), 'content-encoding': 'gzip' }, body: 'not gzip' })).status).toBe(400)
    expect(stats()).toEqual([])
  })

  it('413 for bodies over the cap, sent or after gzip', async () => {
    const big = new Uint8Array(MAX_BODY + 1)
    expect((await post('/v1/logs', { headers: { ...JSON_CT, ...auth() }, body: big })).status).toBe(413)
    const bomb = await gzip(new Uint8Array(MAX_BODY * 2))
    expect(bomb.length).toBeLessThan(MAX_BODY)
    expect((await post('/v1/logs', { headers: { ...JSON_CT, ...auth(), 'content-encoding': 'gzip' }, body: bomb })).status).toBe(413)
  })

  it('404 for other signals', async () => {
    expect((await post('/v1/profiles', { headers: { ...JSON_CT, ...auth() }, body: '{}' })).status).toBe(404)
  })
})
