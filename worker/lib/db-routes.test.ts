// GET /api/db/queries on the real app, with Basin SQL faked at fetch. The statement route is in sql-texts.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sortStatements } from '../../shared/db-insights'
import type { DbQueriesResponse } from '../../shared/query/responses'
import { MAX_STATEMENTS } from './db-queries'
import { MAX_GROUPS, REPEATS } from './query/insights'
import { hashStatement } from './sql-texts'
import { browser, fakeBasin, signedIn, testEnv, type TestEnv } from './test-app'

const trace = (c: string) => c.repeat(32)
const ref = (c: string) => `${trace(c)} ${c.repeat(16)} 2026-11-28T10:00:01.123456Z`
const SQL = 'SELECT id, note FROM orders WHERE id = $1'
const OLD = [`${SQL} AND status IN ($2, $3)`, `${SQL} AND status IN ($2)`]

/** A row of the statements query. */
const group = (k: string, o: Record<string, unknown> = {}) => ({
  k, calls: 100, total_ns: 1e9, p50_ns: 1e6, p95_ns: 2e6, max_ns: 3e6, errors: 0, error_ns: 0, rows_calls: 100, rows_sum: 200, rows_max: 5,
  slow_calls: 0, slow_over_ns: 0, slow_first: 0, slow_first_over_ns: 0, slow_alone: 0, slowest: ref('a'), error_ref: ref('b'), rows_ref: ref('c'), slow_first_ref: ref('d'),
  name: 'SELECT orders', system: 'postgresql', summary: 'SELECT orders', spanName: 'SELECT orders', operation: 'SELECT', tbl: 'orders', text: null, services: ['web', 'api'], ...o,
})
const none = { calls: 0, total_ns: null, p95_ns: null, errors: null, traces: 0, statements: 0, unreadable: null }

let t: TestEnv
let b: Awaited<ReturnType<typeof signedIn>>
let basin: ReturnType<typeof fakeBasin>
let rows: { statements: Record<string, unknown>[]; repeats: Record<string, unknown>[]; callers: Record<string, unknown>[]; totals: Record<string, unknown>[]; series: Record<string, unknown>[] }

beforeEach(async () => {
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  rows = { statements: [], repeats: [], callers: [], totals: [none], series: [] }
  basin = fakeBasin((sql) => (sql.includes('"per_trace"') ? rows.repeats : sql.includes('"entry"') ? rows.callers : sql.includes('date_bin') ? rows.series : sql.includes('approx_distinct') ? rows.totals : rows.statements))
  vi.stubGlobal('fetch', basin.fetch)
  b = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const get = async (q = '') => (await (await b(`/db/queries?project=one${q}`)).json()) as DbQueriesResponse

it('needs a user and an existing project', async () => {
  expect((await browser(t)('/db/queries?project=one')).status).toBe(401)
  expect((await b('/db/queries')).status).toBe(400)
  expect((await browser(t)('/db/queries?project=*')).status).toBe(401)
  expect((await b('/db/queries?project=nope')).status).toBe(404)
  expect(basin.queries).toHaveLength(0)
})

it('looks at the last 24 h by default, at most 7 days', async () => {
  const { meta } = await get()
  expect(meta.to - meta.from).toBe(86400_000)
  const from = Date.now() - 86400_000 * 8
  expect((await b(`/db/queries?project=one&last=7d`)).status).toBe(200)
  expect((await b(`/db/queries?project=one&from=${from}&to=${from + 7 * 86400_000}`)).status).toBe(200)
  const n = basin.queries.length
  for (const bad of ['last=8d', 'last=x', `from=${from}`, `from=${from}&to=${from}`, `from=${from}&to=${from + 7 * 86400_000 + 1}`]) {
    const res = await b(`/db/queries?project=one&${bad}`)
    expect([res.status, await res.json()], bad).toEqual([400, expect.objectContaining({ error: 'invalid_window' })])
  }
  expect(basin.queries).toHaveLength(n)
})

it('books each query, and sums their cost', async () => {
  const { meta } = await get()
  const stats = t.sqlite.prepare('SELECT kind, project_id FROM query_stats').all()
  expect(stats).toHaveLength(5)
  for (const s of stats) expect(s).toEqual({ kind: 'db', project_id: 'p1' })
  expect(meta.bytesScanned).toBe(5 * 1234)
  for (const sql of basin.queries) expect(sql).toContain(`"project_id" = 'p1'`)
})

it('answers an empty window with zeros', async () => {
  expect(await get()).toMatchObject({ totals: { calls: 0, totalNs: 0, p95Ns: 0, statements: 0, truncated: false }, queries: [], candidates: [], series: { buckets: [] } })
})

it('Basin errors are the route’s', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ success: false, errors: [{ message: 'nope' }] }, { status: 400 }))
  const res = await b('/db/queries?project=one')
  expect([res.status, await res.json()]).toEqual([400, { error: 'bad_query', message: 'nope' }])
  vi.stubGlobal('fetch', async () => {
    throw new DOMException('timed out', 'TimeoutError')
  })
  expect((await b('/db/queries?project=one')).status).toBe(504)
  t.env.BASIN_SQL_TOKEN = ''
  expect((await b('/db/queries?project=one')).status).toBe(503)
})

it('joins the groups of one statement: hashed spans and older ones by text', async () => {
  const { hash } = (await hashStatement(OLD[0], 'postgresql'))!
  rows.statements = [
    group('t:1', { text: OLD[0], total_ns: 5e9, p95_ns: 9e6, max_ns: 9e6, slowest: ref('e') }),
    group(`h:${hash}`, { errors: 2, services: ['jobs'] }),
    group('t:2', { text: OLD[1], calls: 300, rows_calls: 0, rows_sum: null, rows_max: null }),
  ]
  rows.repeats = [
    { k: 't:1', traces: 10, calls: 100, p95: 12, max: 20, worst: `${trace('1')} 2026-11-28T10:00:00Z` },
    { k: `h:${hash}`, traces: 50, calls: 100, p95: 2, max: 30, worst: `${trace('2')} 2026-11-28T10:00:00Z` },
  ]
  rows.callers = [
    { k: 't:1', path: 'GET /orders', calls: 90, total_ns: 4e9 },
    { k: 't:2', path: null, calls: 10, total_ns: 5e9 },
    { k: `h:${hash}`, path: 'GET /orders', calls: 10, total_ns: 2e9 },
  ]
  rows.totals = [{ calls: 500, total_ns: 7e9, p95_ns: 8e6, errors: 2, traces: 60, statements: 3, unreadable: 0 }]
  const body = await get()
  expect(body.queries).toEqual([
    {
      project: { slug: 'one', name: 'One' }, id: hash, idKind: 'hash', approximate: true, summary: 'SELECT orders', spanName: 'SELECT orders', operation: 'SELECT', table: 'orders', system: 'postgresql', services: ['api', 'jobs', 'web'],
      calls: 500, totalNs: 7e9, p50Ns: 1e6, p95Ns: 9e6, maxNs: 9e6, errors: 2, errorNs: 0, rows: { avg: 2, max: 5 },
      perTrace: { traces: 60, calls: 200, p95: 12, max: 30 },
      slow: { calls: 0, first: 0, alone: 0, overNs: 0, firstOverNs: 0 },
      callers: [{ path: 'GET /orders', calls: 100, totalNs: 6e9 }, { path: null, calls: 10, totalNs: 5e9 }],
      moreCallers: 0,
      traces: {
        slowest: { traceId: trace('e'), spanId: 'e'.repeat(16), ts: '2026-11-28T10:00:01.123Z' },
        repeats: { traceId: trace('2'), spanId: null, ts: '2026-11-28T10:00:00.000Z' },
        error: { traceId: trace('b'), spanId: 'b'.repeat(16), ts: '2026-11-28T10:00:01.123Z' },
        rows: { traceId: trace('c'), spanId: 'c'.repeat(16), ts: '2026-11-28T10:00:01.123Z' },
        slowFirst: null,
      },
    },
  ])
  expect(body.totals.statements).toBe(1)
  expect(body.candidates.map((c) => c.kind).sort()).toEqual(['repeated'])
})

it('says which kind of id each has, and never sends SQL', async () => {
  const secret = 'SELECT ssn FROM people'
  rows.statements = [
    group(`h:${trace('f')}`),
    group('t:1', { text: secret, summary: null, operation: null, tbl: null, name: 'pg.query' }),
    group('n:INSERT facts', { name: 'INSERT facts', summary: null, operation: null, tbl: null }),
    group("n:'; rm -rf /", { name: `${secret} `.repeat(20), summary: null }),
    group('h:$(reboot)', { slowest: 'not a ref' }),
  ]
  const { queries } = await get()
  expect(queries.map((q) => q.idKind)).toEqual(['hash', 'text', 'name', 'name', 'name'])
  expect(queries[1]).toMatchObject({ summary: 'SELECT people', operation: 'SELECT', table: 'people', approximate: false })
  expect(queries[2]).toMatchObject({ operation: 'INSERT', table: 'facts' })
  for (const q of queries) {
    expect(q.id).toMatch(q.idKind === 'name' ? /^name-[0-9a-f]{16}$/ : /^[0-9a-f]{32}$/)
    expect(q.summary.length).toBeLessThanOrEqual(100)
  }
  expect(JSON.stringify(queries[1])).not.toContain('ssn')
  expect(queries[4].traces.slowest).toBeNull()
  // the same ids next time
  expect((await get()).queries.map((q) => q.id)).toEqual(queries.map((q) => q.id))
})

it('caps the list by total time and says so; the totals cover everything', async () => {
  rows.statements = Array.from({ length: MAX_STATEMENTS + 1 }, (_, i) => group(`n:s${i}`, { total_ns: 1e6 - i }))
  rows.totals = [{ ...none, calls: 12345, statements: 190 }]
  const some = await get()
  expect(some.queries).toHaveLength(MAX_STATEMENTS)
  expect(some.totals).toMatchObject({ calls: 12345, statements: MAX_STATEMENTS + 1, truncated: true })
  rows.statements = Array.from({ length: MAX_GROUPS }, (_, i) => group(`n:s${i}`))
  rows.totals = [{ ...none, statements: 5000 }]
  expect((await get()).totals).toMatchObject({ statements: 5000, truncated: true })
})

describe('every project', () => {
  const two = () => t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p2', 'Two', 'two', 0)").run()
  const all = async (q = '') => (await (await b(`/db/queries?project=*${q}`)).json()) as DbQueriesResponse
  const none = Object.fromEntries(Object.values(REPEATS).map((c) => [c, null]))
  const of = (project_id: string, k: string, o: Record<string, unknown> = {}) => ({ project_id, groups: 1, ...none, ...group(k, o) })
  const total = (project_id: string | null, o: Record<string, unknown> = {}) => ({ project_id, calls: 100, total_ns: 1e12, p95_ns: 2e6, errors: 0, traces: 50, statements: 1, unreadable: 0, ...o })

  it('without projects: an empty answer, and no query', async () => {
    t.sqlite.exec('DELETE FROM projects')
    const r = await all('&last=1h')
    expect(r).toMatchObject({ totals: { calls: 0, statements: 0, truncated: false }, projects: [], queries: [], candidates: [], series: { buckets: [] }, meta: { bytesScanned: 0 } })
    expect(r.meta.to - r.meta.from).toBe(3600_000)
    expect((await b('/db/queries?project=*&last=8d')).status).toBe(400)
    expect(basin.queries).toHaveLength(0)
  })

  it('asks for every project D1 has and no other, booked as none', async () => {
    two()
    await all('&project_id=p9')
    expect(basin.queries).toHaveLength(4)
    for (const sql of basin.queries) {
      expect(sql).toContain(`"project_id" IN ('p1', 'p2')`)
      expect(sql).not.toContain(`'p9'`)
    }
    expect(t.sqlite.prepare('SELECT DISTINCT kind, project_id FROM query_stats').all()).toEqual([{ kind: 'db', project_id: null }])
  })

  it('with a single project, its rows are its own', async () => {
    rows.statements = [group(`h:${trace('f')}`)]
    rows.totals = [{ ...total(null), project_id: undefined }]
    const r = await all()
    expect(basin.queries).toHaveLength(5)
    expect(r.queries.map((q) => q.project)).toEqual([{ slug: 'one', name: 'One' }])
    expect(t.sqlite.prepare('SELECT DISTINCT project_id FROM query_stats').all()).toEqual([{ project_id: null }])
  })

  it('one statement in two projects is two, each with its own numbers, callers and share', async () => {
    two()
    const k = `h:${trace('f')}`
    rows.statements = [
      of('p1', k, { total_ns: 5e9, [REPEATS.traces]: 10, [REPEATS.calls]: 100, [REPEATS.p95]: 3, [REPEATS.max]: 4, [REPEATS.worst]: `${trace('1')} 2026-11-28T10:00:00Z` }),
      of('p2', k, { total_ns: 1e9, [REPEATS.traces]: 5, [REPEATS.calls]: 5, [REPEATS.p95]: 1, [REPEATS.max]: 1 }),
      of('p9', k),
    ]
    rows.callers = [{ project_id: 'p1', k, path: 'GET /a', calls: 1, total_ns: 1 }, { project_id: 'p2', k, path: 'GET /b', calls: 2, total_ns: 2 }]
    rows.totals = [total(null, { calls: 200, total_ns: 102e10, p95_ns: 7e6 }), total('p1'), total('p2', { total_ns: 2e9 })]
    const r = await all()
    expect(r.queries.map((q) => [q.project.slug, q.id, q.totalNs, q.perTrace.p95, q.callers[0].path])).toEqual([['one', trace('f'), 5e9, 3, 'GET /a'], ['two', trace('f'), 1e9, 1, 'GET /b']])
    expect(r.queries[0].traces.repeats?.traceId).toBe(trace('1'))
    // 50% of its own project's time, 0.1% of them all
    expect(r.candidates).toMatchObject([{ kind: 'busy', project: { slug: 'two' }, evidence: { share: 0.5 } }])
    expect(r.totals).toMatchObject({ calls: 200, p95Ns: 7e6, statements: 2, truncated: false })
    expect(r.projects.map((p) => [p.project.slug, p.totals.totalNs])).toEqual([['one', 1e12], ['two', 2e9]])
  })

  it('cuts the list without losing a small project, a slow rare statement or a candidate, and says whose it cut', async () => {
    two()
    rows.statements = [
      ...Array.from({ length: 400 }, (_, i) => of('p1', `n:s${i}`, { name: `s${i}`, total_ns: 1e10 - i, groups: 402 })),
      of('p1', 'n:rare', { name: 'rare', summary: 'rare', calls: 5, total_ns: 20e9 / 10, p50_ns: 4e8, p95_ns: 4e8, max_ns: 4e8, groups: 402 }),
      of('p1', 'n:waits', { name: 'waits', summary: 'waits', calls: 6, total_ns: 6e9, p50_ns: 1e9, p95_ns: 1e9, slow_calls: 6, slow_over_ns: 3e9, groups: 402 }),
      of('p2', 'n:small', { name: 'small', summary: 'small', total_ns: 5 }),
    ]
    rows.totals = [total(null, { calls: 41_000 }), total('p1', { statements: 390 }), total('p2')]
    const r = await all()
    expect(r.queries).toHaveLength(MAX_STATEMENTS)
    expect(r.queries.map((q) => q.summary)).toEqual(expect.arrayContaining(['rare', 'waits', 'small']))
    // sorted by p95 the list starts with the slowest there are
    expect(sortStatements(r.queries, 'p95').slice(0, 2).map((q) => q.summary)).toEqual(['waits', 'rare'])
    expect(r.candidates).toMatchObject([{ kind: 'slow', summary: 'waits' }])
    expect(r.projects.map((p) => [p.project.slug, p.totals.statements, p.totals.truncated])).toEqual([['one', 402, true], ['two', 1, false]])
    expect(r.totals).toMatchObject({ calls: 41_000, statements: 403, truncated: true })
  })

  it('a project whose groups Basin cut is truncated, however short the list', async () => {
    two()
    rows.statements = [of('p1', 'n:a', { groups: 900 }), of('p2', 'n:b')]
    rows.totals = [total(null), total('p1', { statements: 900 }), total('p2')]
    expect((await all()).projects.map((p) => [p.project.slug, p.totals.statements, p.totals.truncated])).toEqual([['one', 900, true], ['two', 1, false]])
  })

  it('is for lists: a statement’s SQL, a query and a trace stay in one project', async () => {
    two()
    const refused = [b(`/db/statements/${trace('f')}?project=*`), b('/query?project=*', { body: { signal: 'spans', timeRange: { last: '1h' } } }), b(`/traces/${trace('f')}?project=*&ts=${Date.now()}`), b('/query/histogram?project=*', { body: { signal: 'spans', timeRange: { last: '1h' } } }), b('/services?project=*')]
    for (const res of await Promise.all(refused)) expect([res.status, await res.json()], res.url).toEqual([400, expect.objectContaining({ error: 'project_required' })])
    expect(basin.queries).toHaveLength(0)
  })
})
