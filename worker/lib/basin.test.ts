import { afterEach, describe, expect, it, vi } from 'vitest'
import { basinNamespace, basinQuery, basinRunner, BasinError, msTimestamp, pruneQueryStats, PRUNE_BATCH, PRUNE_MAX_BATCHES, QUERY_STATS_TTL_MS } from './basin'
import { fakeBasin, testEnv, type TestEnv } from './test-app'

const cfg = (f: (url: string, init: RequestInit) => Promise<Response>, timeoutMs?: number) => ({ accountId: 'acct', token: 'tok', bucket: 'b', fetch: f as unknown as typeof fetch, timeoutMs })
const ok = (rows: Record<string, unknown>[], schema: { name: string; type: string }[] = []) =>
  Response.json({ success: true, errors: [], result: { rows, schema: schema.map((s) => ({ name: s.name, descriptor: { type: { name: s.type } } })), metrics: { bytes_scanned: 99, files_scanned: 3 } } })
const kind = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof BasinError ? e.kind : 'other'))

describe('basinQuery', () => {
  it('posts the SQL with the token to the bucket’s endpoint', async () => {
    let seen: { url: string; init: RequestInit } | null = null
    await basinQuery(cfg(async (url, init) => ((seen = { url, init }), ok([]))), 'SELECT 1')
    expect(seen!.url).toBe('https://api.sql.cloudflarestorage.com/api/v1/accounts/acct/basin-sql/query/b')
    expect(new Headers(seen!.init.headers).get('authorization')).toBe('Bearer tok')
    expect(JSON.parse(String(seen!.init.body))).toEqual({ query: 'SELECT 1' })
  })

  it('parses json columns and trims µs timestamps to ms', async () => {
    const r = await basinQuery(cfg(async () => ok([{ ts: '2026-11-28T19:02:03.968000Z', attributes: '{"a":[1]}', bad: '{nope', n: 5 }], [{ name: 'ts', type: 'timestamp' }])), 'q', { json: ['attributes', 'bad'] })
    expect(r.rows).toEqual([{ ts: '2026-11-28T19:02:03.968Z', attributes: { a: [1] }, bad: '{nope', n: 5 }])
    expect(r).toMatchObject({ bytesScanned: 99, filesScanned: 3 })
    expect(msTimestamp('2026-11-28T19:02:03Z')).toBe('2026-11-28T19:02:03.000Z')
    expect(msTimestamp('later')).toBe('later')
  })

  it('returns the column order of the response schema', async () => {
    const r = await basinQuery(cfg(async () => ok([{ b: 1, a: 2 }], [{ name: 'a', type: 'int64' }, { name: 'b', type: 'int64' }])), 'q')
    expect(r.columns).toEqual(['a', 'b'])
  })

  it('maps failures to kinds', async () => {
    expect(await kind(basinQuery(null, 'q'))).toBe('not_configured')
    expect(await kind(basinQuery(cfg(async () => new Response('', { status: 401 })), 'q'))).toBe('unauthorized')
    expect(await kind(basinQuery(cfg(async () => Response.json({ success: false, errors: [{ code: 1, message: 'syntax' }] }, { status: 400 })), 'q'))).toBe('bad_query')
    expect(await kind(basinQuery(cfg(async () => new Response('busy', { status: 503 })), 'q'))).toBe('unavailable')
    expect(await kind(basinQuery(cfg(async () => Promise.reject(new TypeError('network'))), 'q'))).toBe('unavailable')
    const hang = (_u: string, init: RequestInit) => new Promise<Response>((_, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))
    expect(await kind(basinQuery(cfg(hang, 20), 'q'))).toBe('timeout')
  })
})

describe('basinRunner', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  const runner = (t: TestEnv) => basinRunner(t.env, (p) => void t.pending.push(p))
  const stats = (t: TestEnv) => t.sqlite.prepare('SELECT project_id, kind, ms, bytes_scanned, files_scanned, rows, error FROM query_stats').all()
  const withProject = (t: TestEnv) => t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()

  it('books a success with its cost, rows and project', async () => {
    const t = testEnv()
    withProject(t)
    vi.stubGlobal('fetch', fakeBasin(() => [{ a: 1 }, { a: 2 }]).fetch)
    const r = await runner(t)('SELECT 1', { kind: 'events', projectId: 'p1' })
    await Promise.all(t.pending)
    expect(r.rows).toHaveLength(2)
    expect(stats(t)).toEqual([expect.objectContaining({ project_id: 'p1', kind: 'events', bytes_scanned: 1234, files_scanned: 2, rows: 2, error: null })])
  })

  it('books a failure with its error kind and rethrows it', async () => {
    const t = testEnv()
    vi.stubGlobal('fetch', fakeBasin(() => Response.json({ success: false, errors: [{ code: 1, message: 'syntax' }] }, { status: 400 })).fetch)
    expect(await kind(runner(t)('SELEC', { kind: 'cube', projectId: null }))).toBe('bad_query')
    await Promise.all(t.pending)
    expect(stats(t)).toEqual([expect.objectContaining({ project_id: null, kind: 'cube', bytes_scanned: 0, rows: 0, error: 'bad_query' })])
  })

  it('books nothing when Basin is not configured', async () => {
    const t = testEnv({ BASIN_SQL_TOKEN: '' })
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    expect(await kind(runner(t)('SELECT 1', { kind: 'events', projectId: null }))).toBe('not_configured')
    await Promise.all(t.pending)
    expect(f).not.toHaveBeenCalled()
    expect(stats(t)).toEqual([])
  })

  it('logs a failed stats write and still answers', async () => {
    const t = testEnv()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', fakeBasin(() => [{ a: 1 }]).fetch)
    t.env = { ...t.env, DB: { prepare: () => ({ bind: () => ({ run: async () => Promise.reject(new Error('d1 down')) }) }) } as unknown as D1Database }
    const r = await runner(t)('SELECT 1', { kind: 'facet', projectId: null })
    await Promise.all(t.pending)
    expect(r.rows).toHaveLength(1)
    expect(err).toHaveBeenCalledWith('query_stats', expect.any(Error))
  })

  it('defaults the namespace to houston', () => {
    expect(basinNamespace({ BASIN_NAMESPACE: '' })).toBe('houston')
    expect(basinNamespace({ BASIN_NAMESPACE: 'staging' })).toBe('staging')
  })
})

describe('pruneQueryStats', () => {
  const NOW = Date.UTC(2026, 10, 30, 12)
  const setup = (ages: number[]) => {
    const t = testEnv()
    const ins = t.sqlite.prepare("INSERT INTO query_stats (project_id, kind, at, ms, bytes_scanned, files_scanned, rows, error) VALUES (NULL, 'cube', ?, 1, 0, 0, 0, NULL)")
    for (const age of ages) ins.run(NOW - age)
    const left = () => (t.sqlite.prepare('SELECT at FROM query_stats ORDER BY id').all() as { at: number }[]).map((r) => NOW - r.at)
    return { t, left }
  }

  it('deletes rows older than 30 days and keeps the rest', async () => {
    const { t, left } = setup([QUERY_STATS_TTL_MS + 2, QUERY_STATS_TTL_MS + 1, QUERY_STATS_TTL_MS, 1000])
    expect(await pruneQueryStats(t.env.DB, NOW)).toBe(2)
    expect(left()).toEqual([QUERY_STATS_TTL_MS, 1000])
  })

  it('works through a backlog in bounded batches, oldest first', async () => {
    const old = PRUNE_BATCH * PRUNE_MAX_BATCHES + 3
    const { t, left } = setup([...Array.from({ length: old }, (_, i) => QUERY_STATS_TTL_MS + old - i), 5])
    expect(await pruneQueryStats(t.env.DB, NOW)).toBe(PRUNE_BATCH * PRUNE_MAX_BATCHES)
    expect(left()).toHaveLength(4)
    expect(await pruneQueryStats(t.env.DB, NOW)).toBe(3)
    expect(left()).toEqual([5])
  })
})
