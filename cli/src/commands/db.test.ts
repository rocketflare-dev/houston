// The `db` commands, run through the real command tree against a faked server.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dbCandidates, type DbStatement, type DbTotals } from '../../../shared/db-insights.ts'
import type { DbQueriesResponse } from '../../../shared/query/responses.ts'
import { EXIT } from '../errors.ts'
import { buildProgram } from '../program.ts'

const hash = 'a'.repeat(32)
let requests: URL[]
let answer: (url: URL) => Response
let out: string
let err: string

beforeEach(() => {
  requests = []
  out = err = ''
  for (const [k, v] of Object.entries({ HOUSTON_CONFIG: '/nonexistent/houston.json', HOUSTON_URL: 'https://houston.example.com', HOUSTON_TOKEN: 'hsc_test', HOUSTON_PROJECT: 'shop', HOUSTON_PROFILE: '' })) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', async (url: URL) => (requests.push(url), answer(url)))
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += s), true))
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += s), true))
})
afterEach(() => {
  process.exitCode = undefined
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const run = (...args: string[]) => buildProgram().parseAsync(args, { from: 'user' })


const ref = (c: string) => ({ traceId: c.repeat(32), spanId: c.repeat(16), ts: '2026-11-28T10:00:00.000Z' })
const statement = (o: Partial<DbStatement> = {}): DbStatement => ({
  project: { slug: 'shop', name: 'Shop' }, id: hash, idKind: 'hash', approximate: false, summary: 'SELECT orders', spanName: 'SELECT orders', operation: 'SELECT', table: 'orders', system: 'postgresql', services: ['api'],
  calls: 1000, totalNs: 5e9, p50Ns: 4e6, p95Ns: 9e6, maxNs: 2e7, errors: 0, errorNs: 0, rows: null,
  perTrace: { traces: 10, calls: 1000, p95: 95, max: 120 }, slow: { calls: 0, first: 0, alone: 0, overNs: 0, firstOverNs: 0 },
  callers: [{ path: 'GET /orders\u001b[2J', calls: 1000, totalNs: 5e9 }], moreCallers: 0,
  traces: { slowest: ref('1'), repeats: ref('2'), error: null, rows: null, slowFirst: null }, ...o,
})
const other = statement({ id: `name-${'b'.repeat(16)}`, idKind: 'name', summary: 'INSERT \u001b[31mfacts', calls: 10, totalNs: 6e9, p95Ns: 1e9, perTrace: { traces: 10, calls: 10, p95: 1, max: 1 } })
const totals: DbTotals = { calls: 1010, totalNs: 11e9, p95Ns: 1e7, errors: 0, traces: 20, statements: 2, unreadable: 0, truncated: false }
const blog = { slug: 'blog', name: 'Blog' }
const projects = [{ project: statement().project, totals }, { project: blog, totals: { ...totals, statements: 340, truncated: true } }]
const overview = (queries = [statement(), other]): DbQueriesResponse => ({ totals, projects, queries, candidates: dbCandidates(queries, projects), series: { bucketSeconds: 1800, buckets: [] }, meta: { ms: 1, bytesScanned: 1, from: 0, to: 1 } })
const sent = (path: string) => requests.filter((u) => u.pathname.startsWith(path))
const missing = () => Response.json({ error: 'not_found' }, { status: 404 })

it('candidates: each with its trace and query commands, by time at stake', async () => {
  answer = () => Response.json(overview())
  await run('db', 'candidates')
  expect(requests[0].pathname + requests[0].search).toBe('/api/db/queries?project=shop&last=24h')
  expect(out).toContain(`houston trace ${'2'.repeat(32)} --ts 2026-11-28T10:00:00.000Z\n`)
  expect(out).toContain(`houston db query ${hash}\n`)
  out = ''
  await run('db', 'candidates', '--kind', 'repeated', '--since', '2h', '--project', 'one')
  expect(requests[1].search).toBe('?project=one&last=2h')
  expect(out).toContain(`houston db query ${hash} --since 2h --project one\n`)
  expect(out).not.toContain('2. ')
  out = ''
  await run('db', 'candidates', '--json', '--limit', '1')
  expect(JSON.parse(out)).toEqual({ totals, projects, candidates: overview().candidates.slice(0, 1), meta: overview().meta })
})

it('queries: sorted, without control characters from the data', async () => {
  answer = () => Response.json(overview())
  await run('db', 'queries')
  expect(out.indexOf('facts')).toBeLessThan(out.indexOf('SELECT orders'))
  expect(out).not.toContain('\u001b[31m')
  out = ''
  await run('db', 'queries', '--sort', 'repeats', '--from', '1764324000000', '--to', '1764327600000', '--json')
  expect(requests[1].search).toBe('?project=shop&from=1764324000000&to=1764327600000')
  expect(JSON.parse(out).queries.map((q: DbStatement) => q.id)).toEqual([hash, other.id])
})

it('--url: the page with the same window, kinds, sort and statement, without asking the server', async () => {
  await run('db', 'candidates', '--kind', 'slow,busy', '--url')
  await run('db', 'queries', '--sort', 'p95', '--since', '1h', '--url')
  await run('db', 'query', hash, '--from', '1764324000000', '--to', '1764327600000', '--url')
  const page = 'https://houston.example.com/database?project=shop'
  expect(out.trim().split('\n')).toEqual([`${page}&last=24h&kind=slow%2Cbusy`, `${page}&last=1h&sort=p95`, `${page}&from=1764324000000&to=1764327600000&statement=${hash}`])
  expect(requests).toHaveLength(0)
})

it('refuses bad options before asking the server', async () => {
  for (const args of [['candidates', '--kind', 'odd'], ['queries', '--sort', 'name'], ['queries', '--since', '8d'], ['candidates', '--since', 'x'], ['candidates', '--limit', '0'], ['query', 'abc']]) {
    process.exitCode = undefined
    await run('db', ...args)
    expect(process.exitCode, args.join(' ')).toBe(EXIT.invalid)
  }
  expect(requests).toHaveLength(0)
})

it('--all-projects: one ranked list that says whose each is, with commands for that project', async () => {
  const theirs = statement({ project: blog, totalNs: 50e9 })
  answer = () => Response.json({ ...overview([theirs, statement(), other]), totals: { ...totals, truncated: true } })
  vi.stubEnv('HOUSTON_PROJECT', '')
  await run('db', 'candidates', '--all-projects')
  expect(requests[0].search).toBe('?project=*&last=24h')
  expect(out).toMatch(/^1\. .*blog/)
  expect(out).toContain(`houston trace ${'2'.repeat(32)} --ts 2026-11-28T10:00:00.000Z --project blog\n`)
  expect(out).toContain(`houston db query ${hash} --project blog\n`)
  expect(out).toContain(`houston db query ${hash} --project shop\n`)
  for (const l of out.split('\n').filter((x) => x.includes('houston '))) expect(l).toContain('--project ')
  out = ''
  await run('db', 'queries', '--all-projects', '--sort', 'p95')
  expect(out.split('\n')[0]).toMatch(/^PROJECT /)
  expect(out.split('\n').slice(1, 4).map((l) => l.split(' ')[0])).toEqual(['shop', 'blog', 'shop'])
  expect(err).toContain('blog')
  out = ''
  await run('db', 'candidates', '--all-projects', '--url')
  expect(out).toBe('https://houston.example.com/database?project=*&last=24h\n')
})

it('--all-projects: not with --project, and not on one statement', async () => {
  for (const args of [['candidates', '--all-projects', '--project', 'one'], ['queries', '--all-projects', '--project', 'one', '--url']]) {
    process.exitCode = undefined
    await run('db', ...args)
    expect(process.exitCode, args.join(' ')).toBe(EXIT.invalid)
  }
  await expect(buildProgram().exitOverride().parseAsync(['db', 'query', hash, '--all-projects'], { from: 'user' })).rejects.toThrow()
  expect(requests).toHaveLength(0)
})

it('query: the SQL with the statement’s numbers, callers and traces', async () => {
  answer = (u) => Response.json(u.pathname.includes('/statements/') ? { hash, text: 'select "\u001b[31ma" from t' } : overview())
  await run('db', 'query', hash.toUpperCase())
  expect(sent('/api/db/statements/')[0].pathname + sent('/api/db/statements/')[0].search).toBe(`/api/db/statements/${hash}?project=shop`)
  expect(out.split(/\s+/).join(' ')).toContain('select "[31ma" from t')
  expect(out).toContain('GET /orders[2J')
  expect(out).toContain(`houston trace ${'1'.repeat(32)}`)
  out = ''
  await run('db', 'query', hash, '--json')
  expect(JSON.parse(out)).toMatchObject({ id: hash, hash, text: 'select "\u001b[31ma" from t', statement: { calls: 1000 }, candidates: [{ kind: 'repeated' }] })
})

it('query: takes the SQL from the slowest span when none is stored', async () => {
  const spans = [{ span_id: 'x', attributes: { 'db.query.text': 'select 0' } }, { span_id: '1'.repeat(16), attributes: { 'db.query.text': "select id from orders where note = 'private'" } }]
  answer = (u) => (u.pathname.includes('/statements/') ? missing() : Response.json(u.pathname.startsWith('/api/traces/') ? { traceId: '1'.repeat(32), spans } : overview([statement({ idKind: 'text' })])))
  await run('db', 'query', hash, '--json')
  expect(sent('/api/traces/')[0].pathname).toBe(`/api/traces/${'1'.repeat(32)}`)
  expect(JSON.parse(out).text).toBe('select id from orders where note = ?')
})

it('query: a statement known by its span name has numbers and no SQL', async () => {
  answer = () => Response.json(overview())
  await run('db', 'query', other.id, '--json')
  expect(requests.map((u) => u.pathname)).toEqual(['/api/db/queries'])
  expect(JSON.parse(out)).toMatchObject({ id: other.id, hash: null, text: null, statement: { calls: 10 } })
})

it('query: the SQL alone when the numbers can’t be had', async () => {
  answer = (u) => (u.pathname.includes('/statements/') ? Response.json({ hash, text: 'select 1' }) : Response.json({ error: 'not_configured' }, { status: 503 }))
  await run('db', 'query', hash, '--json')
  expect(JSON.parse(out)).toMatchObject({ text: 'select 1', statement: null, meta: null })
  expect(process.exitCode).toBeUndefined()
})

it('query: exits not found for an id with neither SQL nor calls, and as the server did when it is down', async () => {
  answer = (u) => (u.pathname.includes('/statements/') ? missing() : Response.json(overview([])))
  await run('db', 'query', hash)
  expect(process.exitCode).toBe(EXIT.notFound)
  answer = (u) => (u.pathname.includes('/statements/') ? missing() : Response.json({ error: 'timeout' }, { status: 504 }))
  await run('db', 'query', hash)
  expect(process.exitCode).toBe(EXIT.unavailable)
})
