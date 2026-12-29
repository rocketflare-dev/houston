// GET /api/llm/usage on the real app, with Basin SQL faked at fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LLM_MAX_GROUPS, sortUsage } from '../../shared/llm-usage'
import type { LlmUsageResponse } from '../../shared/query/responses'
import { PRICES_KEY } from './prices/store'
import { HARD_LIMIT } from './query/compile'
import { browser, fakeBasin, signedIn, testEnv, type TestEnv } from './test-app'

const COLS = ['provider', 'model', 'billed', 'operation', 'path', 'service', 'agent']
type Cols = Partial<Record<'provider' | 'model' | 'billed' | 'operation' | 'path' | 'service' | 'agent', string | null>>
/** A row of the usage query: the columns given are what it is grouped by (null = grouped by it, and absent). */
const row = (cols: Cols, o: Record<string, unknown> = {}) => ({
  g: COLS.reduce((m, c) => m * 2 + (c in cols ? 0 : 1), 0),
  ...Object.fromEntries(COLS.map((c) => [c, null])), ...cols,
  calls: 10, errors: 1, used_calls: 9, truncated: 2, traces: 5, total_ns: 1e9, p50_ns: 1e6, p95_ns: 2e6, max_ns: 3e6,
  uncached_tokens: 1000, output_tokens: 100, cache_read_tokens: 20_000, cache_write_tokens: 0, slowest: `${'a'.repeat(32)} ${'b'.repeat(16)} 2026-11-28T10:00:01.123456Z`, ...o,
})
const opus = { provider: 'anthropic', model: 'claude-opus-5-6' }
const p = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }
const oss = { input: 0.2, output: 0.3 }
const usd = (1000 * p.input + 100 * p.output + 20_000 * p.cacheRead) / 1e6
const URL_ = 'https://prices.example.com/list.json'
const synced = (table: object) =>
  void t.sqlite.prepare('INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)').run(PRICES_KEY, JSON.stringify({ url: URL_, etag: null, fetchedAt: 5, count: 2, table }))

let t: TestEnv
let b: Awaited<ReturnType<typeof signedIn>>
let basin: ReturnType<typeof fakeBasin>
let rows: { usage: Record<string, unknown>[]; series: Record<string, unknown>[]; unreadable: Record<string, unknown>[] }

beforeEach(async () => {
  t = testEnv({ GENAI_PRICES_URL: URL_ })
  synced({ anthropic: [['claude-opus-5-6', p.input, p.output, p.cacheRead, p.cacheWrite]], cloudflare: [['@cf/openai/gpt-oss-20b', oss.input, oss.output, null, null]] })
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  rows = { usage: [], series: [], unreadable: [{ calls: 0 }] }
  basin = fakeBasin((sql) => (sql.includes('GROUPING SETS') ? rows.usage : sql.includes('date_bin') ? rows.series : rows.unreadable))
  vi.stubGlobal('fetch', basin.fetch)
  b = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const get = async (q = '') => (await (await b(`/llm/usage?project=one${q}`)).json()) as LlmUsageResponse

it('needs a user and an existing project', async () => {
  expect((await browser(t)('/llm/usage?project=one')).status).toBe(401)
  expect((await b('/llm/usage')).status).toBe(400)
  expect((await browser(t)('/llm/usage?project=*')).status).toBe(401)
  expect((await b('/llm/usage?project=nope')).status).toBe(404)
  expect(basin.queries).toHaveLength(0)
})

it('looks at the last 24 h by default, at most 7 days', async () => {
  const { meta } = await get()
  expect(meta.to - meta.from).toBe(86400_000)
  expect((await b('/llm/usage?project=one&last=7d')).status).toBe(200)
  const n = basin.queries.length
  for (const bad of ['last=8d', 'last=x', 'from=1', 'from=5&to=5', `from=0&to=${7 * 86400_000 + 1}`]) {
    const res = await b(`/llm/usage?project=one&${bad}`)
    expect([res.status, await res.json()], bad).toEqual([400, expect.objectContaining({ error: 'invalid_window' })])
  }
  expect(basin.queries).toHaveLength(n)
})

it('books each query, and sums their cost', async () => {
  const { meta } = await get()
  expect(t.sqlite.prepare('SELECT DISTINCT kind, project_id, COUNT(*) AS n FROM query_stats').all()).toEqual([{ kind: 'llm', project_id: 'p1', n: 3 }])
  expect(meta.bytesScanned).toBe(3 * 1234)
})

it('answers an empty window with zeros, and no cost', async () => {
  expect(await get()).toMatchObject({ totals: { calls: 0, noUsage: 0, cost: null, unpriced: { calls: 0, tokens: 0 }, unreadable: 0, cut: false, slowest: null }, models: [], paths: [], services: [], rows: [], series: { buckets: [] }, prices: { sources: [{ checkedAt: 5 }, { checkedAt: null }] } })
})

it('Basin errors are the route’s', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ success: false, errors: [{ message: 'nope' }] }, { status: 400 }))
  const res = await b('/llm/usage?project=one')
  expect([res.status, await res.json()]).toEqual([400, { error: 'bad_query', message: 'nope' }])
  t.env.BASIN_SQL_TOKEN = ''
  expect((await b('/llm/usage?project=one')).status).toBe(503)
})

it('takes each list’s numbers from its own groups, and its cost from their parts', async () => {
  const billed = { billed: 'claude-opus-5-6' }
  rows.usage = [
    row({}, { calls: 20, used_calls: 18, p95_ns: 7e6 }),
    row(opus, { calls: 20, p95_ns: 6e6 }),
    row({ path: 'GET /a' }, { p95_ns: 5e6 }),
    row({ path: null }),
    row({ service: 'web' }),
    row({ ...opus, operation: 'chat', path: 'GET /a', service: 'web', agent: null }),
    row({ ...opus, ...billed }), row({ ...opus, billed: 'claude-opus-5-6-20261201' }),
    row({ ...opus, ...billed, path: 'GET /a' }), row({ ...opus, ...billed, path: null }),
    row({ ...opus, ...billed, service: 'web' }),
    row({ ...opus, ...billed, operation: 'chat', path: 'GET /a', service: 'web', agent: null }),
    { ...row({}), g: 3 }, // no such grouping
  ]
  const r = await get()
  expect(r.totals).toMatchObject({ calls: 20, noUsage: 2, p95Ns: 7e6, cost: expect.closeTo(2 * usd, 10) })
  expect(r.models).toEqual([expect.objectContaining({ ...opus, calls: 20, p95Ns: 6e6, cost: expect.closeTo(2 * usd, 10), billed: [{ model: 'claude-opus-5-6', price: p }, { model: 'claude-opus-5-6-20261201', price: p }] })])
  expect(r.paths.map((x) => [x.path, x.p95Ns])).toEqual([['GET /a', 5e6], [null, 2e6]])
  expect(r.paths[0]).toMatchObject({ errors: 1, truncated: 2, tokens: { input: 1000, output: 100, cacheRead: 20_000, cacheWrite: 0 }, slowest: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) } })
  for (const l of [r.paths, r.services, r.rows]) for (const x of l) expect(x.cost).toBeCloseTo(usd, 10)
  expect(r.rows).toEqual([expect.objectContaining({ ...opus, operation: 'chat', path: 'GET /a', service: 'web', agent: null })])
})

it('counts what has no price apart, never as a cost of 0', async () => {
  const unknown = { provider: 'example-ai', model: 'chat-small' }
  const noCache = { provider: 'workers_ai', model: '@cf/openai/gpt-oss-20b' }
  const silent = { used_calls: 0, uncached_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }
  rows.usage = [
    row({}), ...[unknown, noCache, opus].map((m) => row(m)),
    row({ ...unknown, billed: 'chat-small' }), row({ ...noCache, billed: noCache.model }), row({ ...opus, billed: opus.model }, silent),
  ]
  const { models, totals } = await get()
  const by = Object.fromEntries(models.map((m) => [m.model, m]))
  expect(by['chat-small']).toMatchObject({ cost: null, unpriced: { calls: 9, tokens: 21_100 }, billed: [{ price: null }] })
  expect(by[noCache.model]).toMatchObject({ cost: expect.closeTo((1000 * oss.input + 100 * oss.output) / 1e6, 12), unpriced: { calls: 0, tokens: 20_000 } })
  expect(by['claude-opus-5-6']).toMatchObject({ cost: null, unpriced: { calls: 0, tokens: 0 } }) // no usage reported: not known, not free
  expect(models.at(0)!.model).toBe(noCache.model)
  expect(totals.unpriced).toEqual({ calls: 9, tokens: 41_100 })
})

it('prices the model that answered, else the one asked for', async () => {
  synced({ openai: [['gpt-6.3-astra', 100, 200, null, null], ['small', 1, 1, null, null]] })
  const asked = { provider: 'openai', model: 'gpt-6.3-astra' }
  rows.usage = [row(asked), ...['gpt-6.3-astra-2026-12-01', 'small', 'never-heard-of'].map((billed) => row({ ...asked, billed }))]
  const r = await get()
  expect(r.models[0].billed.map((x) => x.price?.input)).toEqual([100, 1, 100])
  expect(r.prices.sources).toEqual([expect.objectContaining({ host: 'prices.example.com', checkedAt: 5 }), expect.objectContaining({ name: 'Cloudflare', checkedAt: null })])
})

it('buckets per model, whatever it was billed as; the rest of the numbers too', async () => {
  const at = { bucket: '2026-11-28T10:00:00.000000Z' }
  rows.series = [{ ...row({ ...opus, billed: 'claude-opus-5-6' }), ...at }, { ...row({ ...opus, billed: null }), ...at }, { ...row({ provider: 'x', model: 'y', billed: 'y' }), ...at }]
  rows.unreadable = [{ calls: 7 }]
  const { series, totals } = await get()
  expect(series.buckets).toHaveLength(2)
  expect(series.buckets[0]).toMatchObject({ bucket: '2026-11-28T10:00:00.000Z', ...opus, calls: 20, tokens: { input: 2000, cacheRead: 40_000 }, cost: expect.closeTo(2 * usd, 10) })
  expect(series.buckets[1]).toMatchObject({ cost: null, unpriced: { calls: 9, tokens: 21_100 } })
  expect(totals.unreadable).toBe(7)
})

it('caps each list by cost and says so', async () => {
  rows.usage = [row({}), ...Array.from({ length: LLM_MAX_GROUPS + 1 }, (_, i) => row({ path: `GET /${i}` }))]
  const some = await get()
  expect([some.paths.length, some.totals.cut]).toEqual([LLM_MAX_GROUPS, true])
  rows.usage = Array.from({ length: HARD_LIMIT }, () => row({}))
  expect((await get()).totals.cut).toBe(true)
})

describe('every project', () => {
  const all = async (q = '') => (await (await b(`/llm/usage?project=*${q}`)).json()) as LlmUsageResponse
  /** A row of the query over several projects: project_id is one more thing it can be grouped by. */
  const of = (project_id: string | undefined, cols: Cols, o: Record<string, unknown> = {}) => ({ ...row(cols, o), g: row(cols).g + (project_id === undefined ? 128 : 0), project_id: project_id ?? null, groups: 1 })
  beforeEach(() => void t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p2', 'Two', 'two', 0)").run())

  it('without projects: an empty answer, and no query', async () => {
    t.sqlite.exec('DELETE FROM projects')
    expect(await all()).toMatchObject({ totals: { calls: 0, cost: null, cut: false, cutProjects: [] }, projects: [], models: [], rows: [], meta: { bytesScanned: 0 } })
    expect(basin.queries).toHaveLength(0)
  })

  it('asks for every project D1 has, booked as none', async () => {
    await all()
    for (const sql of basin.queries) expect(sql).toContain(`"project_id" IN ('p1', 'p2')`)
    expect(t.sqlite.prepare('SELECT DISTINCT kind, project_id FROM query_stats').all()).toEqual([{ kind: 'llm', project_id: null }])
  })

  it('a model is one over all projects and says whose; paths and services are each project’s own', async () => {
    const billed = { ...opus, billed: opus.model }
    rows.usage = [
      of(undefined, {}, { calls: 30 }), of(undefined, opus, { calls: 30, p95_ns: 9e6 }), of(undefined, billed, { uncached_tokens: 2000, output_tokens: 200, cache_read_tokens: 40_000 }),
      ...['p1', 'p2'].flatMap((p, i) => [
        of(p, {}, { calls: 10 + i }), of(p, opus, { calls: 10 + i, p95_ns: 5e6 + i }), of(p, billed),
        of(p, { path: 'GET /a' }), of(p, { ...billed, path: 'GET /a' }), of(p, { service: 'web' }), of(p, { ...billed, service: 'web' }),
        of(p, { ...opus, operation: 'chat', path: 'GET /a', service: 'web', agent: null }), of(p, { ...billed, operation: 'chat', path: 'GET /a', service: 'web', agent: null }),
      ]),
    ]
    const r = await all()
    expect(r.models).toHaveLength(1)
    expect(r.models[0]).toMatchObject({ ...opus, calls: 30, p95Ns: 9e6, cost: expect.closeTo(2 * usd, 10) })
    expect(r.models[0].projects.map((p) => [p.project.slug, p.calls, p.p95Ns]).sort()).toEqual([['one', 10, 5e6], ['two', 11, 5e6 + 1]])
    for (const p of r.models[0].projects) expect(p.cost).toBeCloseTo(usd, 10)
    expect(r.projects.map((p) => [p.project.slug, p.calls]).sort()).toEqual([['one', 10], ['two', 11]])
    for (const l of [r.projects, r.paths, r.services, r.rows]) {
      expect(l.map((x) => x.project.slug).sort()).toEqual(['one', 'two'])
      for (const x of l) expect(x.cost).toBeCloseTo(usd, 10)
    }
    expect(r.totals.cost).toBeCloseTo(2 * usd, 10)
  })

  it('cuts a list without losing a small project or the slowest, and says whose it cut', async () => {
    rows.usage = [
      of(undefined, {}),
      ...Array.from({ length: 400 }, (_, i) => [of('p1', { path: `GET /${i}` }), of('p1', { ...opus, billed: opus.model, path: `GET /${i}` })]).flat(),
      of('p1', { path: 'GET /slow' }, { p95_ns: 9e9 }),
      of('p2', { path: 'GET /small' }, { total_ns: 1 }),
    ]
    const r = await all()
    expect(r.paths).toHaveLength(LLM_MAX_GROUPS)
    expect(sortUsage(r.paths, 'p95')[0].path).toBe('GET /slow')
    expect(r.paths.find((p) => p.project.slug === 'two')!.path).toBe('GET /small')
    expect(r.totals).toMatchObject({ cut: true, cutProjects: ['one'] })
  })
})
