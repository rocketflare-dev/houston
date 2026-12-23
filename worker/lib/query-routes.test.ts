// The query API end to end on the real migrations, with Basin SQL faked at fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browser, fakeBasin, signedIn, testEnv, type TestEnv } from './test-app'

let t: TestEnv
let b: Awaited<ReturnType<typeof signedIn>>
let basin: ReturnType<typeof fakeBasin>

const TRACE = '5b8efff798038103d269b633813fc60c'
const stats = () => t.sqlite.prepare('SELECT * FROM query_stats ORDER BY id').all() as Record<string, unknown>[]
const lastSql = () => basin.queries[basin.queries.length - 1]

function answer(sql: string): Record<string, unknown>[] | Response {
  if (sql.includes('date_bin')) return [{ bucket: '2026-11-28T10:00:00.000000Z', value: 3 }]
  if (sql.includes(`"status" = 'ERROR'`) && sql.includes('"trace_id" IN')) return [{ trace_id: TRACE }]
  if (sql.includes('"trace_id" = ')) return sql.includes(TRACE) ? [{ trace_id: TRACE, span_id: 'a1', attributes: '{"k":1}', events: '[]' }] : []
  if (sql.includes('AS "last_seen"')) return [{ name: 'order.placed', count: '12', errors: '1', services: '2', last_seen: '2026-11-28T10:00:01.123Z' }]
  if (sql.includes('AS "count"')) return [{ value: 'api', count: 10 }, { value: 'web', count: 4 }]
  if (sql.includes('"p95_ns"')) return [{ service: 'api', spans: 20, errors: 1, p50_ns: 1e6, p95_ns: 9e6 }]
  if (sql.includes('AS "logs"')) return [{ service: 'api', logs: 50, errors: 2 }, { service: 'worker', logs: 7, errors: 0 }]
  return [{ ts: '2026-11-28T10:00:01.123000Z', service: 'api', body: 'hi', attributes: '{"a":{"b":1}}', resource: '{}' }]
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
  basin = fakeBasin(answer)
  vi.stubGlobal('fetch', basin.fetch)
  b = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const logsQuery = { signal: 'logs', timeRange: { last: '15m' }, filters: [{ field: 'service', op: 'eq', value: 'api' }] }

describe('access', () => {
  it('needs a session', async () => {
    const anon = browser(t)
    expect((await anon('/query?project=one', { body: logsQuery })).status).toBe(401)
    expect((await anon('/services?project=one')).status).toBe(401)
    expect((await anon('/events?project=one')).status).toBe(401)
    expect(basin.queries).toEqual([])
  })

  it('needs an existing project, by id or slug', async () => {
    expect((await b('/query', { body: logsQuery })).status).toBe(400)
    expect((await b('/query?project=nope', { body: logsQuery })).status).toBe(404)
    expect((await b('/query?project=*', { body: logsQuery })).status).toBe(400)
    expect((await b('/services?project=*')).status).toBe(400)
    expect((await b('/query?project=p1', { body: logsQuery })).status).toBe(200)
    expect((await b('/query?project=two', { body: logsQuery })).status).toBe(200)
    expect(lastSql()).toContain(`"project_id" = 'p2'`)
  })

  it('unknown /api paths still 404', async () => {
    expect((await b('/nothing-here')).status).toBe(404)
  })
})

describe('POST /api/query', () => {
  it('compiles the AST for the request’s project and parses json columns and timestamps', async () => {
    const res = await b('/query?project=one', { body: logsQuery })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { rows: Record<string, unknown>[]; meta: Record<string, number> }
    expect(body.rows[0]).toMatchObject({ service: 'api', attributes: { a: { b: 1 } }, resource: {} })
    expect(body.meta).toMatchObject({ bytesScanned: 1234 })
    expect(body.meta.to - body.meta.from).toBe(15 * 60_000)
    expect(lastSql()).toContain(`"project_id" = 'p1'`)
    expect(lastSql()).toContain(`"service" = 'api'`)
  })

  it('records cost and latency per query', async () => {
    await b('/query?project=one', { body: logsQuery })
    await b('/query?project=one', { body: { ...logsQuery, agg: { fn: 'count' }, groupBy: ['service'] } })
    expect(stats()).toMatchObject([
      { project_id: 'p1', kind: 'events', bytes_scanned: 1234, files_scanned: 2, rows: 1, error: null },
      { project_id: 'p1', kind: 'aggregate', error: null },
    ])
  })

  it('400 with issues for a bad AST, and nothing reaches Basin', async () => {
    for (const body of [{}, { ...logsQuery, signal: 'nope' }, { ...logsQuery, filters: [{ field: "attr.x'y", op: 'eq', value: 1 }] }, { ...logsQuery, sql: 'SELECT 1' }, { ...logsQuery, limit: 5000 }]) {
      const res = await b('/query?project=one', { body })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) })
    }
    expect(basin.queries).toEqual([])
  })

  it('maps Basin failures: bad query 400, service 502, timeout 504; records the error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    basin = fakeBasin(() => Response.json({ success: false, errors: [{ code: 40003, message: 'type mismatch' }], result: null }, { status: 400 }))
    vi.stubGlobal('fetch', basin.fetch)
    let res = await b('/query?project=one', { body: logsQuery })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'bad_query', message: 'type mismatch' })

    vi.stubGlobal('fetch', async () => new Response('oops', { status: 500 }))
    expect((await b('/query?project=one', { body: logsQuery })).status).toBe(502)

    vi.stubGlobal('fetch', async () => {
      throw new DOMException('timed out', 'TimeoutError')
    })
    expect((await b('/query?project=one', { body: logsQuery })).status).toBe(504)
    expect(stats().map((s) => s.error)).toEqual(['bad_query', 'unavailable', 'timeout'])
  })

  it('503 when Basin is not configured', async () => {
    t.env.BASIN_SQL_TOKEN = ''
    const res = await b('/query?project=one', { body: logsQuery })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ error: 'not_configured' })
  })
})

describe('histogram, traces, facets, services', () => {
  it('histogram: buckets and the bucket size', async () => {
    const res = await b('/query/histogram?project=one', { body: { ...logsQuery, agg: { fn: 'count' }, groupBy: ['severity'] } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ bucketSeconds: 15, buckets: [{ value: 3 }] })
    expect(stats()[0]).toMatchObject({ kind: 'histogram' })
  })

  it('trace errors: the listed traces that have an ERROR span; 400 for bad ids or windows', async () => {
    const other = '0af7651916cd43dd8448eb211c80319c'
    const body = { traceIds: [TRACE, other], from: Date.now() - 3600_000, to: Date.now() }
    const res = await b('/traces/errors?project=one', { body })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ traceIds: [TRACE] })
    expect(lastSql()).toContain(`"project_id" = 'p1'`)
    expect(lastSql()).toContain(`"trace_id" IN ('${TRACE}', '${other}')`)
    expect(stats().at(-1)).toMatchObject({ kind: 'trace_errors' })
    const n = basin.queries.length
    for (const bad of [{ ...body, traceIds: [] }, { ...body, traceIds: ["x' OR 1=1"] }, { ...body, traceIds: TRACE }, { ...body, to: body.from }, { ...body, from: 'x' }, { ...body, from: 0, to: 40 * 86400_000 }])
      expect((await b('/traces/errors?project=one', { body: bad })).status).toBe(400)
    expect(basin.queries.length).toBe(n)
  })

  it('trace: by id with a time hint; 404 when no spans; 400 for a bad id or hint', async () => {
    const hint = Date.parse('2026-11-28T10:00:00Z')
    const res = await b(`/traces/${TRACE.toUpperCase()}?project=one&ts=${hint}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ traceId: TRACE, spans: [{ span_id: 'a1', attributes: { k: 1 }, events: [] }] })
    expect(lastSql()).toContain(`"ts" >= TIMESTAMP '2026-11-28T09:00:00.000Z'`)
    expect((await b(`/traces/${TRACE}?project=one&ts=2026-11-28T10:00:00Z`)).status).toBe(200)
    expect((await b(`/traces/${'f'.repeat(32)}?project=one`)).status).toBe(404)
    expect((await b(`/traces/not-a-trace?project=one`)).status).toBe(400)
    expect((await b(`/traces/${TRACE}?project=one&ts=soon`)).status).toBe(400)
  })

  it('trace: with the root span\'s duration, searches just the root\'s minutes; 400 for a bad duration', async () => {
    const root = Date.parse('2026-11-28T10:00:00Z')
    expect((await b(`/traces/${TRACE}?project=one&ts=${root}&dur=1500`)).status).toBe(200)
    expect(lastSql()).toContain(`"ts" >= TIMESTAMP '2026-11-28T09:58:00.000Z'`)
    expect(lastSql()).toContain(`"ts" < TIMESTAMP '2026-11-28T10:05:01.500Z'`)
    const n = basin.queries.length
    for (const dur of ['-1', 'x', String(2 * 86400_000)]) expect((await b(`/traces/${TRACE}?project=one&ts=${root}&dur=${dur}`)).status).toBe(400)
    // a duration without the root's ts means nothing
    expect((await b(`/traces/${TRACE}?project=one&dur=10`)).status).toBe(400)
    expect(basin.queries.length).toBe(n)
  })

  it('facets: top values, cached 5 minutes per project, signal, field and window', async () => {
    const first = await (await b('/facets/service?project=one&signal=logs&window=1h')).json()
    expect(first).toMatchObject({ cached: false, values: [{ value: 'api', count: 10 }, { value: 'web', count: 4 }] })
    const again = await (await b('/facets/service?project=one&signal=logs&window=1h')).json()
    expect(again).toMatchObject({ cached: true, values: [{ value: 'api', count: 10 }, { value: 'web', count: 4 }] })
    expect(basin.queries).toHaveLength(1)
    // a different signal, window or project is its own entry
    await b('/facets/service?project=one&signal=spans&window=1h')
    await b('/facets/service?project=one&signal=logs&window=6h')
    await b('/facets/service?project=two&signal=logs&window=1h')
    expect(basin.queries).toHaveLength(4)
    // expired entries are recomputed
    t.sqlite.prepare('UPDATE facet_cache SET computed_at = computed_at - 301000').run()
    expect(await (await b('/facets/service?project=one&signal=logs&window=1h')).json()).toMatchObject({ cached: false })
  })

  it('facets: attribute fields; bad fields, signals and windows are 400', async () => {
    expect((await b('/facets/attr.db.system.name?project=one&signal=spans')).status).toBe(200)
    expect(lastSql()).toContain(`json_as_text("attributes", 'db.system.name')`)
    // a promoted key is its column, and shares the column's cache entry
    const aliased = await (await b('/facets/attr.http.route?project=one&signal=spans')).json()
    expect(aliased).toMatchObject({ field: 'http_route', cached: false })
    expect(lastSql()).toMatch(/^SELECT "http_route" AS "value"/)
    expect(await (await b('/facets/http_route?project=one&signal=spans')).json()).toMatchObject({ cached: true })
    expect((await b('/facets/project_id?project=one')).status).toBe(400)
    expect((await b("/facets/attr.a'b?project=one")).status).toBe(400)
    expect((await b('/facets/service?project=one&signal=events')).status).toBe(400)
    expect((await b('/facets/service?project=one&window=30d')).status).toBe(400)
  })

  it('services: spans and logs merged per service', async () => {
    const res = await b('/services?project=one&window=1h')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { services: Record<string, unknown>[] }
    expect(body.services).toEqual([
      { service: 'api', spans: 20, spanErrors: 1, p50Ns: 1e6, p95Ns: 9e6, logs: 50, logErrors: 2 },
      { service: 'worker', spans: 0, spanErrors: 0, p50Ns: null, p95Ns: null, logs: 7, logErrors: 0 },
    ])
    expect(basin.queries).toHaveLength(2)
  })

  it('events: one row per name for the project and range; 400 for a bad range', async () => {
    const res = await b('/events?project=one&last=6h')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { events: unknown[]; meta: { from: number; to: number } }
    expect(body.events).toEqual([{ name: 'order.placed', count: 12, errors: 1, services: 2, lastSeen: '2026-11-28T10:00:01.123Z' }])
    expect(body.meta.to - body.meta.from).toBe(6 * 3600_000)
    expect(lastSql()).toContain(`"project_id" = 'p1'`)
    expect(stats().at(-1)).toMatchObject({ kind: 'event_names' })
    const from = Date.now() - 3600_000
    expect((await b(`/events?project=one&from=${from}&to=${from + 60_000}`)).status).toBe(200)
    const n = basin.queries.length
    for (const bad of ['last=90d', 'last=x', `from=${from}`, `from=${from}&to=${from}`]) expect((await b(`/events?project=one&${bad}`)).status, bad).toBe(400)
    expect((await b('/events')).status).toBe(400)
    expect(basin.queries).toHaveLength(n)
  })
})

describe('saved queries', () => {
  it('create, list, rename, replace, delete; per project', async () => {
    const created = await b('/saved-queries?project=one', { body: { name: ' Errors ', query: logsQuery } })
    expect(created.status).toBe(201)
    const { query: q } = (await created.json()) as { query: { id: string; name: string; query: unknown; createdBy: string } }
    expect(q).toMatchObject({ name: 'Errors', createdBy: 'u1', query: { signal: 'logs', limit: 100 } })

    expect(((await (await b('/saved-queries?project=one')).json()) as { queries: unknown[] }).queries).toHaveLength(1)
    expect(((await (await b('/saved-queries?project=two')).json()) as { queries: unknown[] }).queries).toHaveLength(0)

    const renamed = await b(`/saved-queries/${q.id}?project=one`, { method: 'PATCH', body: { name: 'Gateway errors' } })
    expect(await renamed.json()).toMatchObject({ query: { name: 'Gateway errors', query: { signal: 'logs' } } })
    const replaced = await b(`/saved-queries/${q.id}?project=one`, { method: 'PATCH', body: { query: { signal: 'spans', timeRange: { last: '1h' } } } })
    expect(await replaced.json()).toMatchObject({ query: { name: 'Gateway errors', query: { signal: 'spans' } } })

    // another project can't touch it
    expect((await b(`/saved-queries/${q.id}?project=two`, { method: 'PATCH', body: { name: 'x' } })).status).toBe(404)
    expect((await b(`/saved-queries/${q.id}?project=two`, { method: 'DELETE' })).status).toBe(404)
    expect((await b(`/saved-queries/${q.id}?project=one`, { method: 'DELETE' })).status).toBe(200)
    expect((await b(`/saved-queries/${q.id}?project=one`, { method: 'DELETE' })).status).toBe(404)
  })

  it('keeps the table columns: cleaned for the signal, kept on rename, cleared with null, refused when invalid', async () => {
    const created = await b('/saved-queries?project=one', { body: { name: 'Cols', query: logsQuery, columns: ['ts', 'attr.http.route', 'attr.user.id', '@attrs', 'nope'] } })
    expect(created.status).toBe(201)
    const { query: q } = (await created.json()) as { query: { id: string; columns: string[] | null } }
    expect(q.columns).toEqual(['ts', 'http_route', 'attr.user.id', '@attrs'])
    const renamed = await b(`/saved-queries/${q.id}?project=one`, { method: 'PATCH', body: { name: 'Cols 2' } })
    expect(((await renamed.json()) as { query: { columns: unknown } }).query.columns).toEqual(q.columns)
    expect((await b(`/saved-queries/${q.id}?project=one`, { method: 'PATCH', body: { columns: 'ts' } })).status).toBe(400)
    expect((await b(`/saved-queries/${q.id}?project=one`, { method: 'PATCH', body: { columns: ['duration_ns'] } })).status).toBe(400)
    const spans = await b(`/saved-queries/${q.id}?project=one`, { method: 'PATCH', body: { query: { signal: 'spans', timeRange: { last: '1h' } }, columns: ['ts', 'duration_ns'] } })
    expect(((await spans.json()) as { query: { columns: unknown } }).query.columns).toEqual(['ts', 'duration_ns'])
    const cleared = await b(`/saved-queries/${q.id}?project=one`, { method: 'PATCH', body: { columns: null } })
    expect(((await cleared.json()) as { query: { columns: unknown } }).query.columns).toBeNull()
    expect((await b('/saved-queries?project=one', { body: { name: 'x', query: logsQuery, columns: [] } })).status).toBe(400)
    const plain = await b('/saved-queries?project=one', { body: { name: 'Plain', query: logsQuery } })
    expect(((await plain.json()) as { query: { columns: unknown } }).query.columns).toBeNull()
  })

  it('refuses bad names and bad ASTs', async () => {
    expect((await b('/saved-queries?project=one', { body: { name: '', query: logsQuery } })).status).toBe(400)
    expect((await b('/saved-queries?project=one', { body: { name: 'x', query: { signal: 'logs' } } })).status).toBe(400)
    expect((await b('/saved-queries?project=one', { body: { name: 'x'.repeat(121), query: logsQuery } })).status).toBe(400)
  })
})
