// The contract with houston's own ingest: what this package sends, posted to the real Worker on the node:sqlite
// stand-in, lands as rows with the promoted columns filled (service, env, service_version, http_*, trace ids).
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
    expect(sql?.attributes).toMatchObject({ 'db.system.name': 'postgresql', 'db.collection.name': 'orders', 'db.query.text': 'select * from "orders" where id = $1' })
    expect(ai?.attributes).toMatchObject({ 'gen_ai.provider.name': 'anthropic', 'gen_ai.usage.input_tokens': 5 })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ service: 'checkout', env: 'staging', severity: 'WARN', body: 'slow order', trace_id: server?.trace_id, span_id: server?.span_id })
    expect((server?.resource as Row)['service.name']).toBeUndefined() // promoted out of the resource
    expect(JSON.stringify([spans, logs])).not.toContain(SECRET)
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
})
