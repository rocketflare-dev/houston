// The contract with houston's own ingest: what this package sends, posted to the real Worker on the node:sqlite
// stand-in, lands as rows with the promoted columns filled (service, env, service_version, http_*, trace ids), and its
// metrics as metrics_v1 rows (type, unit, temporality, buckets, attributes).
// Excluded from otel/tsconfig.json (it imports the Worker); vitest runs it.
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createKey } from '../../worker/lib/api-keys'
import { exporter, testEnv, type TestEnv } from '../../worker/lib/test-app'
import { traceGenAi } from '../src/genai.ts'
import { houstonMiddleware } from '../src/hono.ts'
import { createHouston } from '../src/index.ts'
import { instrumentPgClient } from '../src/sql.ts'

const SECRET = 'sk_live_contract_probe_6060'

let t: TestEnv
let exportErrors: unknown[]
let houston: ReturnType<typeof createHouston>

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  const { key } = await createKey(t.env.DB, 'p1', 'ingest')
  const post = exporter(t)
  exportErrors = []
  houston = createHouston({
    endpoint: 'http://localhost:5299',
    apiKey: key,
    serviceName: 'checkout',
    serviceVersion: 'abc123',
    environment: 'staging',
    genAiPricing: { 'model-a': { input: 3, output: 15 } },
    onExportError: (e) => exportErrors.push(e),
    // the package's POSTs go straight into houston's Worker
    fetch: async (input, init) => post(new URL(String(input)).pathname, { headers: init?.headers as Record<string, string>, body: init?.body as string }),
  })
})

type Row = Record<string, unknown>
const rows = (stream: { sent: unknown[][] }) => stream.sent.flat() as Row[]

describe('ingest contract', () => {
  it('a request span with SQL and gen_ai children and a log flatten with the promoted columns', async () => {
    const db = instrumentPgClient(houston, {
      query: async (_text: string, _params?: unknown[]) => ({ rows: [{ id: 1 }] }),
    })
    const app = new Hono()
    app.use('*', houstonMiddleware(houston))
    app.get('/api/orders/:id', async (c) => {
      await db.query('select * from "orders" where id = $1', [SECRET])
      await traceGenAi(houston, { provider: 'anthropic', model: 'model-a' }, async () => 'ok', () => ({ inputTokens: 5, outputTokens: 2 }))
      houston.log.warn('slow order', { 'order.items': 3 })
      return c.json({ ok: true }, 404)
    })
    expect((await app.request('http://shop.example.test/api/orders/7')).status).toBe(404)
    await Promise.all(t.pending.splice(0))

    expect(exportErrors).toEqual([])
    const spans = rows(t.streams.SPANS)
    const logs = rows(t.streams.LOGS)
    const server = spans.find((r) => r.kind === 'SERVER')
    const sql = spans.find((r) => r.name === 'SELECT orders')
    const ai = spans.find((r) => r.name === 'chat model-a')
    expect(server).toMatchObject({
      project_id: 'p1',
      service: 'checkout',
      env: 'staging',
      service_version: 'abc123',
      name: 'GET /api/orders/:id',
      http_method: 'GET',
      http_route: '/api/orders/:id',
      http_status: 404,
    })
    expect(server?.parent_span_id).toBeUndefined()
    for (const child of [sql, ai]) expect(child).toMatchObject({ trace_id: server?.trace_id, parent_span_id: server?.span_id, kind: 'CLIENT' })
    expect(sql?.attributes).toMatchObject({ 'db.system.name': 'postgresql', 'db.collection.name': 'orders', 'houston.db.query_hash': expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect([...t.data.objects.values()]).toEqual(['select * from "orders" where id = $1']) // the text goes to R2
    expect(ai?.attributes).toMatchObject({ 'gen_ai.provider.name': 'anthropic', 'gen_ai.usage.input_tokens': 5 })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ service: 'checkout', env: 'staging', severity: 'WARN', body: 'slow order', trace_id: server?.trace_id, span_id: server?.span_id })
    expect((server?.resource as Row)['service.name']).toBeUndefined() // promoted out of the resource
    expect(JSON.stringify([spans, logs])).not.toContain(SECRET)
  })

  it('an event lands with its name, no body, and the span it happened in', async () => {
    await houston.run(() => houston.span('checkout', () => houston.event('order.placed', { 'user.id': 'u1' })))
    await Promise.all(t.pending.splice(0))
    const [span] = rows(t.streams.SPANS)
    const [event] = rows(t.streams.LOGS)
    expect(exportErrors).toEqual([])
    expect(event).toMatchObject({ event_name: 'order.placed', service: 'checkout', severity: 'INFO', trace_id: span.trace_id, span_id: span.span_id, attributes: { 'user.id': 'u1' } })
    expect(event).not.toHaveProperty('body')
  })

  it('a 5xx is an ERROR span with its exception event in the row', async () => {
    const app = new Hono()
    app.use('*', houstonMiddleware(houston, { logErrors: false }))
    app.get('/api/boom', () => {
      throw new Error('kaput')
    })
    expect((await app.request('http://shop.example.test/api/boom')).status).toBe(500)
    await Promise.all(t.pending.splice(0))
    const [row] = rows(t.streams.SPANS)
    expect(row).toMatchObject({ status: 'ERROR', http_status: 500, http_route: '/api/boom' })
    expect((row.events as Row[]).map((e) => e.name)).toEqual(['exception'])
  })

  it('the metrics land as metrics_v1 rows with type, unit, temporality, buckets and attributes', async () => {
    const db = instrumentPgClient(houston, { query: async (_text: string, _params?: unknown[]) => ({ rows: [] }) })
    const app = new Hono()
    app.use('*', houstonMiddleware(houston))
    app.get('/api/orders/:id', async (c) => {
      await db.query('select * from "orders" where id = $1', [SECRET])
      await traceGenAi(houston, { provider: 'anthropic', model: 'model-a' }, async () => 'ok', () => ({ inputTokens: 1000, outputTokens: 200 }))
      return c.json({ ok: true })
    })
    await app.request('http://shop.example.test/api/orders/7')
    await Promise.all(t.pending.splice(0))

    expect(exportErrors).toEqual([])
    const metrics = rows(t.streams.METRICS)
    const named = (name: string) => metrics.filter((r) => r.name === name)
    const http = named('http.server.request.duration')[0]
    expect(http).toMatchObject({ project_id: 'p1', service: 'checkout', env: 'staging', service_version: 'abc123', type: 'histogram', unit: 's', temporality: 'DELTA', count: 1 })
    expect(http.attributes).toEqual({ 'http.request.method': 'GET', 'http.route': '/api/orders/:id', 'http.response.status_code': 200 })
    const buckets = http.buckets as { bounds: number[]; counts: number[] }
    expect(buckets.bounds).toEqual([0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10])
    expect(buckets.counts).toHaveLength(15)
    expect(buckets.counts.reduce((a, b) => a + b, 0)).toBe(1)
    expect(typeof http.start_ts).toBe('string')

    expect(named('db.client.operation.duration')[0]).toMatchObject({ type: 'histogram', unit: 's', temporality: 'DELTA', attributes: { 'db.system.name': 'postgresql', 'db.operation.name': 'SELECT', 'db.collection.name': 'orders' } })
    expect(named('gen_ai.client.operation.duration')[0]).toMatchObject({ type: 'histogram', unit: 's', attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': 'model-a' } })
    const tokens = named('gen_ai.client.token.usage')
    expect(tokens.map((r) => [(r.attributes as Row)['gen_ai.token.type'], r.sum, r.unit, r.type])).toEqual([
      ['input', 1000, '{token}', 'histogram'],
      ['output', 200, '{token}', 'histogram'],
    ])
    const [cost] = named('houston.gen_ai.cost')
    expect(cost).toMatchObject({ type: 'sum', unit: 'USD', temporality: 'DELTA', monotonic: true })
    expect(cost.value).toBeCloseTo((1000 * 3 + 200 * 15) / 1e6, 12)
    expect(JSON.stringify(metrics)).not.toContain(SECRET)
  })
})
