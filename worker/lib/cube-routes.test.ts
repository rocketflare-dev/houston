// The semantic layer routes end to end on the real migrations, with Basin SQL faked at fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browser, fakeBasin, fakeKv, signedIn, testEnv, type TestEnv } from './test-app'
import { DEPLOYS_QUERY, HOME_LOAD_PATH, HOURLY_QUERY, readDeploys, readHourly, readTraffic, TRAFFIC_QUERY, type CubeLoadResponse } from '../../shared/home'
import { cacheKeyContext, cacheTtlMs, clearCubeCache, cubeContext } from './cube/app'

let t: TestEnv
let b: Awaited<ReturnType<typeof signedIn>>
let basin: ReturnType<typeof fakeBasin>

const stats = () => t.sqlite.prepare('SELECT * FROM query_stats ORDER BY id').all() as Record<string, unknown>[]
const lastSql = () => basin.queries[basin.queries.length - 1]

function answer(sql: string): Record<string, unknown>[] | Response {
  if (/^EXPLAIN/i.test(sql)) return [{ plan: 'ProjectionExec\n  DataSourceExec: houston.logs_v1 (2 files, 1MB)' }]
  if (sql.includes('BROKEN')) return Response.json({ success: false, errors: [{ code: 1, message: 'syntax error' }] }, { status: 400 })
  return [{ 'Logs.severity': 'ERROR', 'Logs.count': 7 }]
}

const logsQuery = { measures: ['Logs.count'], dimensions: ['Logs.severity'], timeDimensions: [{ dimension: 'Logs.ts', dateRange: 'today' }] }
const rowsOf = (j: unknown) => {
  const r = j as { data?: Record<string, unknown>[]; results?: { data: Record<string, unknown>[] }[] }
  return r.data ?? r.results?.[0]?.data ?? []
}
const project = (ref: string) => ({ 'X-Houston-Project': ref })

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  clearCubeCache()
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

describe('access', () => {
  it('needs a session', async () => {
    const anon = browser(t)
    expect((await anon('/cube/meta')).status).toBe(401)
    expect((await anon('/cube/load', { body: { query: logsQuery } })).status).toBe(401)
    expect(basin.queries).toEqual([])
  })

  it('refuses a cookie write from a foreign origin', async () => {
    expect((await b('/cube/load', { body: { query: logsQuery }, headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })

  it('404s an unknown X-Houston-Project, and takes an id or a slug', async () => {
    const res = await b('/cube/load', { body: { query: logsQuery }, headers: project('nope') })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'project_not_found' })
    expect((await b('/cube/load', { body: { query: logsQuery }, headers: project('p1') })).status).toBe(200)
    expect((await b('/cube/load', { body: { query: logsQuery }, headers: project('two') })).status).toBe(200)
    expect(lastSql()).toContain(`"project_id" IN ('p2')`)
  })
})

describe('GET /api/cube/meta', () => {
  it('lists the three cubes without touching Basin', async () => {
    const res = await b('/cube/meta')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { cubes: { name: string; measures: { name: string }[] }[] }
    expect(body.cubes.map((c) => c.name).sort()).toEqual(['Logs', 'Metrics', 'Spans'])
    expect(body.cubes.find((c) => c.name === 'Spans')!.measures.map((m) => m.name)).toContain('Spans.p95DurationMs')
    expect(basin.queries).toEqual([])
  })
})

describe('load', () => {
  it('with the header, bounds the SQL to that project and the query’s window', async () => {
    const res = await b('/cube/load', { body: { query: logsQuery }, headers: project('one') })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { results: { data: Record<string, unknown>[] }[] }
    expect(body.results[0].data).toEqual([{ 'Logs.severity': 'ERROR', 'Logs.count': 7 }])
    const today = new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString()
    expect(lastSql()).toContain(`"project_id" IN ('p1')`)
    expect(lastSql()).toContain(`"ts" >= TIMESTAMP '${today}'`)
    expect(lastSql()).toContain(`"__ingest_ts" >= TIMESTAMP '`)
  })

  it('without the header, covers every project', async () => {
    await b('/cube/load', { body: { query: logsQuery } })
    expect(lastSql()).toContain(`"project_id" IN ('p1', 'p2')`)
  })

  it('takes the query on GET too', async () => {
    const res = await b(`/cube/load?query=${encodeURIComponent(JSON.stringify(logsQuery))}`, { headers: project('one') })
    expect(res.status).toBe(200)
    expect(lastSql()).toContain(`"project_id" IN ('p1')`)
  })

  it('answers empty without calling Basin when there are no projects', async () => {
    t.sqlite.prepare('DELETE FROM projects').run()
    const res = await b('/cube/load', { body: { query: logsQuery } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { results: { data: unknown[] }[] }).results[0].data).toEqual([])
    expect(basin.queries).toEqual([])
  })

  it('400s a window over 30 days before anything runs', async () => {
    const res = await b('/cube/load', { body: { query: { ...logsQuery, timeDimensions: [{ dimension: 'Logs.ts', dateRange: 'last 3 months' }] } } })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'window_too_large' })
    expect(basin.queries).toEqual([])
  })

  it('maps a Basin failure to its kind, and records it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const q = { ...logsQuery, filters: [{ member: 'Logs.service', operator: 'equals', values: ['BROKEN'] }] }
    const res = await b('/cube/load', { body: { query: q }, headers: project('one') })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'bad_query' })
    expect(stats()).toMatchObject([{ project_id: 'p1', kind: 'cube', error: 'bad_query' }])
  })

  it('records cost per query as kind cube', async () => {
    await b('/cube/load', { body: { query: logsQuery }, headers: project('two') })
    expect(stats()).toMatchObject([{ project_id: 'p2', kind: 'cube', bytes_scanned: 1234, files_scanned: 2, rows: 1, error: null }])
  })

  it('books a cross-project query to no project', async () => {
    await b('/cube/load', { body: { query: logsQuery } })
    expect(stats()).toMatchObject([{ project_id: null, kind: 'cube', error: null }])
  })
})

describe('cache', () => {
  const load = (headers: Record<string, string> = {}) => b('/cube/load', { body: { query: logsQuery }, headers: { ...project('one'), ...headers } })
  const hit = async (res: Response) => ((await res.json()) as { results: { cache?: { hit: boolean } }[] }).results[0].cache?.hit === true

  it('serves a repeat from the CACHE KV: one Basin call, one query_stats row', async () => {
    const kv = fakeKv()
    t.env = { ...t.env, CACHE: kv } as unknown as Env
    expect(await hit(await load())).toBe(false)
    expect(await hit(await load())).toBe(true)
    expect(basin.queries).toHaveLength(1)
    expect(stats()).toHaveLength(1)
    expect([...kv.data.keys()].every((k) => k.startsWith('cube:v1:'))).toBe(true)
    expect(kv.data.size).toBeGreaterThan(0)
  })

  it('falls back to memory without the binding', async () => {
    await load()
    expect(await hit(await load())).toBe(true)
    expect(basin.queries).toHaveLength(1)
  })

  it('x-cache-control: no-cache skips the read and runs the query again', async () => {
    t.env = { ...t.env, CACHE: fakeKv() } as unknown as Env
    await load()
    expect(await hit(await load({ 'x-cache-control': 'no-cache' }))).toBe(false)
    expect(basin.queries).toHaveLength(2)
    expect(stats()).toHaveLength(2)
  })

  it('keeps a result for its window\'s step: 1 min up to 1 h, 5 min up to 24 h, 1 h beyond', async () => {
    const ttls: number[] = []
    for (const last of ['1h', '24h', '7d']) {
      const kv = fakeKv()
      t.env = { ...t.env, CACHE: kv } as unknown as Env
      await b('/cube/load', { body: { query: { measures: ['Logs.count'] } }, headers: { ...project('one'), 'X-Houston-Range': `last=${last}` } })
      const [entry] = [...kv.data.values()].map((e) => JSON.parse(e.value) as { ttlMs: number })
      ttls.push(entry.ttlMs)
    }
    expect(ttls).toEqual([60_000, 300_000, 3600_000])
  })

  it('CUBE_CACHE_TTL_S, when set, is the TTL for every window', () => {
    const day = { from: 0, to: 86400_000 }
    expect(cacheTtlMs({ CUBE_CACHE_TTL_S: '90' }, day)).toBe(90_000)
    expect(cacheTtlMs({ CUBE_CACHE_TTL_S: '' }, day)).toBe(300_000)
    expect(cacheTtlMs({ CUBE_CACHE_TTL_S: 'x' }, { from: 0, to: 3600_000 })).toBe(60_000)
  })

  it('two requests 10 s apart without a stated range share a cache key', async () => {
    const at = Date.UTC(2026, 10, 29, 9, 30, 5)
    const r = { project: 'one', search: new URLSearchParams(), queries: [{ measures: ['Logs.count'] }], userId: 'u1' }
    const a = await cubeContext(t.env.DB, r, at)
    const c = await cubeContext(t.env.DB, { ...r, userId: 'u2' }, at + 10_000)
    if ('error' in a || 'error' in c) throw new Error('no context')
    expect(cacheKeyContext(a)).toBe(cacheKeyContext(c))
    expect(a.window).toEqual({ from: Date.UTC(2026, 10, 28, 9, 30), to: Date.UTC(2026, 10, 29, 9, 35) })
  })
})

describe('the range header', () => {
  const bare = { measures: ['Logs.count'] }
  const window = async (headers: Record<string, string>, path = '/cube/load') => {
    const res = await b(path, { body: { query: bare }, headers })
    expect(res.status).toBe(200)
    return lastSql()
  }

  it('bounds a query without a stated range to X-Houston-Range', async () => {
    const from = Date.UTC(2026, 10, 29, 8, 0)
    const to = Date.UTC(2026, 10, 29, 10, 0)
    const sql = await window({ 'X-Houston-Range': `from=${from}&to=${to}` })
    expect(sql).toContain(`>= TIMESTAMP '${new Date(from).toISOString()}'`)
    expect(sql).toContain(`< TIMESTAMP '${new Date(to).toISOString()}'`)
  })

  it('fills the empty buckets of a time series with zeros on the header’s window', async () => {
    const from = Date.UTC(2026, 10, 29, 8, 0)
    const to = Date.UTC(2026, 10, 29, 11, 0)
    basin = fakeBasin(() => [{ 'Logs.count': 5, 'Logs.ts': '2026-11-29T09:00:00.000Z' }])
    vi.stubGlobal('fetch', basin.fetch)
    const query = { measures: ['Logs.count'], timeDimensions: [{ dimension: 'Logs.ts', granularity: 'hour' }] }
    const res = await b('/cube/load', { body: { query }, headers: { 'X-Houston-Range': `from=${from}&to=${to}` } })
    expect(res.status).toBe(200)
    const data = rowsOf(await res.json())
    expect(data.map((r) => Number(r['Logs.count']))).toEqual([0, 5, 0])
    expect(lastSql()).toContain(`"ts" >= TIMESTAMP '${new Date(from).toISOString()}'`)
    expect(lastSql()).toContain(`"ts" < TIMESTAMP '${new Date(to).toISOString()}'`)
  })

  it('leaves a request without the header unfilled', async () => {
    basin = fakeBasin(() => [{ 'Logs.count': 5, 'Logs.ts': '2026-11-29T09:00:00.000Z' }])
    vi.stubGlobal('fetch', basin.fetch)
    const query = { measures: ['Logs.count'], timeDimensions: [{ dimension: 'Logs.ts', granularity: 'hour' }] }
    const res = await b('/cube/load', { body: { query } })
    expect(rowsOf(await res.json())).toHaveLength(1)
  })

  it('loses to a range the query states', async () => {
    const stated = await b('/cube/load', { body: { query: logsQuery }, headers: { 'X-Houston-Range': 'from=0&to=3600000' } })
    expect(stated.status).toBe(200)
    expect(lastSql()).not.toContain("TIMESTAMP '1970-01-01T00:00:00.000Z'")
  })
})

describe('Home’s traffic and deploys', () => {
  const NOW = Date.UTC(2026, 11, 1, 10, 32, 10)
  const load = async (query: unknown) => {
    const res = await b(HOME_LOAD_PATH, { body: { query } })
    expect(res.status).toBe(200)
    return (await res.json()) as CubeLoadResponse
  }
  const answers = (rows: Record<string, unknown>[]) => {
    basin = fakeBasin(() => rows)
    vi.stubGlobal('fetch', basin.fetch)
  }
  /** Every project, the last 24 h (out to 5 min steps) and the ingest margin. */
  const bounded = (sql: string) => {
    expect(sql).toContain(`"project_id" IN ('p1', 'p2')`)
    expect(sql).toContain(`"ts" >= TIMESTAMP '2026-11-30T10:30:00.000Z'`)
    expect(sql).toContain(`"ts" < TIMESTAMP '2026-12-01T10:35:00.000Z'`)
    expect(sql).toContain(`"__ingest_ts" >= TIMESTAMP '2026-11-30T10:20:00.000Z'`)
  }
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }))
  afterEach(() => void vi.useRealTimers())

  it('reads each project’s requests from its server spans', async () => {
    answers([{ 'Spans.project': 'one', 'Spans.requests': '40', 'Spans.errorPercent': '2.5', 'Spans.p95DurationMs': 120.5 }])
    expect([...readTraffic(await load(TRAFFIC_QUERY))]).toEqual([['one', { requests: 40, errorRate: 0.025, p95Ms: 120.5 }]])
    bounded(lastSql())
    expect(lastSql()).toContain(`"kind" = 'SERVER'`)
  })

  it('reads them by the hour, with no hour filled in', async () => {
    answers([{ 'Spans.project': 'two', 'Spans.requests': 30, 'Spans.errorCount': 2, 'Spans.ts': '2026-12-01T09:00:00Z' }])
    expect([...readHourly(await load(HOURLY_QUERY))]).toEqual([['two', [{ at: Date.UTC(2026, 11, 1, 9), requests: 30, errors: 2 }]]])
    bounded(lastSql())
    expect(lastSql()).toContain(`"kind" = 'SERVER'`)
    expect(lastSql()).toMatch(/date_trunc\('hour'/i)
  })

  it('lists the latest deploys, with no minute filled in', async () => {
    // keys in the select's order, which is how the fake's rows are read
    const row = (severity: string, ts: string) => ({ 'Logs.project': 'one', 'Logs.service': 'api', 'Logs.env': 'production', 'Logs.serviceVersion': 'v1', 'Logs.severity': severity, 'Logs.count': 1, 'Logs.ts': ts })
    answers([row('ERROR', '2026-12-01T09:20:00Z'), row('INFO', '2026-12-01T07:05:00Z')])
    const deploys = readDeploys(await load(DEPLOYS_QUERY))
    expect(deploys.map((d) => [d.project, d.failed, d.at])).toEqual([['one', true, Date.UTC(2026, 11, 1, 9, 20)], ['one', false, Date.UTC(2026, 11, 1, 7, 5)]])
    bounded(lastSql())
    expect(lastSql()).toContain(`"event_name" = 'deployment.finished'`)
    expect(lastSql()).toMatch(/order by "Logs\.ts" desc limit 8/i)
  })

  it('costs three Basin queries, then none while the results are cached', async () => {
    for (let i = 0; i < 2; i++) {
      await load(TRAFFIC_QUERY)
      await load(HOURLY_QUERY)
      await load(DEPLOYS_QUERY)
    }
    expect(basin.queries).toHaveLength(3)
  })

  it('says why when Basin isn’t configured', async () => {
    t.env.BASIN_SQL_TOKEN = ''
    const res = await b(HOME_LOAD_PATH, { body: { query: TRAFFIC_QUERY } })
    expect(res.ok).toBe(false)
    expect(await res.json()).toMatchObject({ error: 'not_configured' })
  })
})

describe('batch, sql, dry-run, explain', () => {
  it('batch runs every query under the same scope', async () => {
    const res = await b('/cube/batch', { body: { queries: [logsQuery, { measures: ['Spans.count'] }] }, headers: project('one') })
    expect(res.status).toBe(200)
    expect(basin.queries).toHaveLength(2)
    for (const sql of basin.queries) expect(sql).toContain(`"project_id" IN ('p1')`)
  })

  it('sql shows the bounded SQL and runs nothing', async () => {
    const res = await b(`/cube/sql?query=${encodeURIComponent(JSON.stringify(logsQuery))}`, { headers: project('one') })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { sql: string }
    expect(body.sql).toContain(`"project_id" IN ('p1')`)
    expect(body.sql).toContain(`"__ingest_ts" >= TIMESTAMP`)
    expect(basin.queries).toEqual([])
  })

  it('dry-run validates without running', async () => {
    const res = await b('/cube/dry-run', { body: { query: logsQuery } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ valid: true })
    expect(basin.queries).toEqual([])
  })

  it('explain sends EXPLAIN and returns Basin’s plan', async () => {
    const res = await b('/cube/explain', { body: { query: logsQuery }, headers: project('one') })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { raw: string }).raw).toContain('DataSourceExec')
    expect(lastSql()).toMatch(/^EXPLAIN /)
    expect(lastSql()).toContain(`"project_id" IN ('p1')`)
  })
})
