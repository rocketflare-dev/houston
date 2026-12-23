// Issues end to end on the real migrations: OTLP in, D1 state, the API.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOUR_MS, MAX_ISSUES, type IssueAlertsResponse, type IssueResponse, type IssuesResponse } from '../../shared/issues/api'
import { issueId } from '../../shared/issues/fingerprint'
import { issueIdentity } from '../../shared/issues/view'
import { JSON_COLUMNS, type Signal } from '../../shared/query/ast'
import type { RowsResponse, TraceResponse } from '../../shared/query/responses'
import worker from '../index'
import { createKey } from './api-keys'
import { HOLD_MS } from './issues/held'
import { MAX_PER_FLUSH, timer } from './issues/record'
import { MAX_VERSIONS, SAMPLE_SLOTS } from './issues/store'
import { rowColumns } from './query/compile'
import { browser, exporter, signedIn, testEnv, type TestEnv } from './test-app'

const NOW = Date.parse('2026-12-01T10:30:00Z')
const MIN = 60_000
const DAY = 24 * HOUR_MS

let t: TestEnv
let post: ReturnType<typeof exporter>
let user: Awaited<ReturnType<typeof signedIn>>
let keys: Record<string, string>
let errors: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
  keys = { p1: (await createKey(t.env.DB, 'p1', 'k')).key, p2: (await createKey(t.env.DB, 'p2', 'k')).key }
  post = exporter(t)
  user = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type Err = { message?: string; type?: string | null; at?: number; version?: string | null; env?: string | null; service?: string; trace?: string; stack?: string }
const attrs = (o: Record<string, string | null | undefined>) => Object.entries(o).filter(([, v]) => v != null).map(([key, v]) => ({ key, value: { stringValue: v } }))
const resource = (e: Err) => ({ attributes: attrs({ 'service.name': e.service ?? 'api', 'service.version': e.version === undefined ? 'v1' : e.version, 'deployment.environment.name': e.env === undefined ? 'production' : e.env }) })
const nano = (ms: number) => `${ms}000000`
const exception = (e: Err) => attrs({ 'exception.type': e.type === undefined ? 'Boom' : e.type, 'exception.message': e.message ?? 'it broke', 'exception.stacktrace': e.stack })
/** `type: null`: an ERROR log without an exception. */
const logsBody = (list: Err[]) => ({
  resourceLogs: list.map((e) => ({ resource: resource(e), scopeLogs: [{ logRecords: [{ timeUnixNano: nano(e.at ?? Date.now()), severityNumber: 17, severityText: 'ERROR', body: { stringValue: e.message ?? 'it broke' }, traceId: e.trace, attributes: e.type === null ? [] : exception(e) }] }] })),
})
const spansBody = (list: Err[]) => ({
  resourceSpans: list.map((e, i) => ({
    resource: resource(e),
    scopeSpans: [{ spans: [{ traceId: e.trace ?? String(i + 1).padStart(32, '0'), spanId: '00000000000000a1', name: 'GET /', kind: 2, startTimeUnixNano: nano(e.at ?? Date.now()), endTimeUnixNano: nano((e.at ?? Date.now()) + 5), status: { code: 2 }, events: [{ name: 'exception', timeUnixNano: nano(e.at ?? Date.now()), attributes: exception(e) }] }] }],
  })),
})
const init = (body: unknown, p = 'p1') => ({ headers: { 'content-type': 'application/json', authorization: `Bearer ${keys[p]}` }, body: JSON.stringify(body) })
const send = async (list: Err[], p = 'p1') => expect((await post('/v1/logs', init(logsBody(list), p))).status).toBe(200)
const sendSpans = async (list: Err[], p = 'p1') => expect((await post('/v1/traces', init(spansBody(list), p))).status).toBe(200)

const rows = (table = 'issues') => t.sqlite.prepare(`SELECT * FROM ${table}`).all() as Record<string, string | number | null>[]
const only = () => {
  expect(rows()).toHaveLength(1)
  return rows()[0]
}
const list = async (query = '') => (await (await user(`/issues?project=one${query}`)).json()) as IssuesResponse
const detail = async (id: unknown, query = '') => (await (await user(`/issues/${id}?project=one${query}`)).json()) as IssueResponse
const patch = (id: unknown, status: unknown, project = 'one') => user(`/issues/${id}?project=${project}`, { method: 'PATCH', body: { status } })
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

/** Holds the flushes until `flush()`; requests are sent without waiting for their waitUntil work. */
function holding() {
  const waits: (() => void)[] = []
  const pending: Promise<unknown>[] = []
  const holds: number[] = []
  timer.sleep = (ms) => (ms ? new Promise((r) => void (holds.push(ms), waits.push(r))) : Promise.resolve())
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  return {
    holds,
    async send(body: unknown, p = 'p1', path = '/v1/logs') {
      const { headers, body: b } = init(body, p)
      const res = await worker.fetch(new Request(`http://localhost:5299${path}`, { method: 'POST', headers, body: b }) as Parameters<typeof worker.fetch>[0], t.env, ctx)
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r)) // the work up to the wait
      return res.status
    },
    async flush() {
      waits.splice(0).forEach((r) => r())
      await Promise.all(pending.splice(0))
    },
  }
}
/** Table rows each batch wrote, and the statements in it. */
function countWrites() {
  const writes: { statements: number; changes: number }[] = []
  const batch = t.env.DB.batch.bind(t.env.DB)
  t.env.DB.batch = (async (l: D1PreparedStatement[]) => {
    const r = await batch(l)
    writes.push({ statements: l.length, changes: r.reduce((n, x) => n + (x.meta.changes as number), 0) })
    return r
  }) as typeof t.env.DB.batch
  return writes
}

describe('ingest makes issues', () => {
  it('records an exception with its text, version, hour and sample', async () => {
    await send([{ message: 'cart 17 is empty', stack: 'Boom: x\n    at total (/app/src/cart.ts:1:1)', trace: '0af7651916cd43dd8448eb211c80319c' }])
    expect(only()).toMatchObject({ project_id: 'p1', service: 'api', env: 'production', kind: 'exception', type: 'Boom', title: 'Boom: cart <n> is empty', culprit: 'total (cart.ts)', version: 'v1', status: 'open', first_seen: NOW, last_seen: NOW, pending_notice: 'new', message: 'cart 17 is empty', regressed_at: null })
    expect(only().stack).toContain('at total')
    expect(rows('issue_versions')).toMatchObject([{ version: 'v1', first_seen: NOW, last_seen: NOW }])
    expect(rows('issue_buckets')).toMatchObject([{ hour: NOW - (NOW % HOUR_MS), logs: 1, spans: 0 }])
    expect(rows('issue_samples')).toMatchObject([{ slot: (NOW / MIN) % SAMPLE_SLOTS, ts: NOW, source: 'logs', trace_id: '0af7651916cd43dd8448eb211c80319c' }])
  })

  it('counts logs and spans of one error apart, in one issue', async () => {
    await send([{}, {}])
    await sendSpans([{}, {}, {}])
    only()
    expect(rows('issue_buckets')).toMatchObject([{ logs: 2, spans: 3 }])
    expect((await list()).issues[0].count).toBe(3)
  })

  it('keeps projects and environments apart', async () => {
    await send([{}, { env: 'staging' }, { env: null }])
    await send([{}], 'p2')
    expect(rows().map((r) => [r.project_id, r.env]).sort()).toEqual([['p1', null], ['p1', 'production'], ['p1', 'staging'], ['p2', 'production']])
    expect((await list('&env=*')).issues).toHaveLength(3)
  })

  it('takes data out of order: the older occurrence moves first_seen and no text', async () => {
    await send([{ message: 'latest 1', version: 'v2' }])
    await send([{ message: 'latest 2', version: 'v1', at: NOW - 2 * HOUR_MS }])
    expect(only()).toMatchObject({ message: 'latest 1', version: 'v2', first_seen: NOW - 2 * HOUR_MS, last_seen: NOW })
    expect(rows('issue_buckets')).toHaveLength(2)
    later(MIN)
    await send([{ message: 'latest 3' }])
    expect(only()).toMatchObject({ message: 'latest 3', version: 'v1', last_seen: NOW + MIN })
  })

  it('an older sample never takes a newer one’s slot', async () => {
    await send([{}])
    await send([{ at: NOW - SAMPLE_SLOTS * MIN }])
    expect(rows('issue_samples')).toMatchObject([{ ts: NOW }])
  })

  it('clamps the future to now, and skips what is over 30 days old', async () => {
    await send([{ at: NOW + DAY }, { at: NOW - 31 * DAY, message: 'ancient' }])
    expect(only()).toMatchObject({ last_seen: NOW, message: 'it broke' })
  })

  it('keeps a bounded number of versions, the latest seen', async () => {
    for (let i = 0; i < MAX_VERSIONS + 5; i++) {
      later(1000)
      await send([{ version: `v${i}` }])
    }
    const versions = rows('issue_versions').map((v) => v.version)
    expect(versions).toHaveLength(MAX_VERSIONS)
    expect(versions).not.toContain('v0')
    expect(versions).toContain(`v${MAX_VERSIONS + 4}`)
  })
})

describe('ingest is never held up or failed by issues', () => {
  it('answers 200 when D1 fails, and logs it', async () => {
    t.env.DB.batch = async () => {
      throw new Error('D1 down')
    }
    await send([{}])
    expect(t.streams.LOGS.sent).toHaveLength(1)
    expect(rows()).toEqual([])
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('issues p1'), expect.any(Error))
  })

  it('answers before anything is recorded', async () => {
    const h = holding()
    expect(await h.send(logsBody([{}]))).toBe(200)
    expect(rows()).toEqual([])
    await h.flush()
    only()
  })

  it.each(['fire-and-forget', 'await'])('records nothing when the send failed (%s)', async (mode) => {
    t.env.INGEST_MODE = mode
    t.streams.LOGS.fail = true
    expect((await post('/v1/logs', init(logsBody([{}])))).status).toBe(mode === 'await' ? 503 : 200)
    expect(rows()).toEqual([])
    t.streams.LOGS.fail = false
    await send([{}])
    only()
  })

  it.each(['off', ' OFF '])('ISSUES=%s writes nothing, and the API says so', async (v) => {
    t.env.ISSUES = v
    const writes = countWrites()
    await send([{}])
    await sendSpans([{}])
    expect(writes).toEqual([])
    expect(rows()).toEqual([])
    expect(t.streams.LOGS.sent).toHaveLength(1)
    expect((await list()).recording).toBe(false)
  })
})

describe('writes are capped', () => {
  it('500 identical errors, over several requests, cost one issue’s writes', async () => {
    const h = holding()
    const writes = countWrites()
    for (let i = 0; i < 5; i++) await h.send(logsBody(Array.from({ length: 100 }, () => ({}))))
    expect(h.holds).toEqual([HOLD_MS])
    await h.flush()
    // the issue, its version, hour and sample; the reopening check changes nothing
    expect(writes).toEqual([{ statements: 5, changes: 4 }])
    expect(rows('issue_buckets')).toMatchObject([{ logs: 500 }])
  })

  it('flushes each project by itself', async () => {
    const h = holding()
    const writes = countWrites()
    await h.send(logsBody([{}]), 'p1')
    await h.send(logsBody([{}]), 'p2')
    await h.flush()
    expect(writes).toHaveLength(2)
    expect(rows().map((r) => r.project_id).sort()).toEqual(['p1', 'p2'])
  })

  it('writes with the bindings of the request that opened the window, not of the ones that joined it', async () => {
    const h = holding()
    await h.send(logsBody([{}]))
    const opener = t.env
    // the next request has its own env, with a limiter of its own
    const joined = { limit: vi.fn(async () => ({ success: true })) }
    t.env = { ...opener, ISSUES_LIMIT: joined } as unknown as Env
    await h.send(logsBody([{}]))
    await h.flush()
    expect(joined.limit).not.toHaveBeenCalled()
    expect(rows('issue_buckets')).toMatchObject([{ logs: 2 }])
  })

  it('at most 20 issues a flush, exceptions before logs, then the most frequent', async () => {
    const logs = Array.from({ length: 30 }, (_, i): Err => ({ type: null, message: `log ${'abcdefghijklmnopqrstuvwxyz'[i % 26].repeat(i + 3)}` }))
    const word = (i: number) => String.fromCharCode(97 + i).repeat(4)
    const exceptions = Array.from({ length: MAX_PER_FLUSH - 1 }, (_, i): Err => ({ type: `E${word(i)}` }))
    await send([...logs, logs[7], ...exceptions])
    expect(rows()).toHaveLength(MAX_PER_FLUSH)
    expect(rows().filter((r) => r.kind === 'exception')).toHaveLength(MAX_PER_FLUSH - 1)
    expect(rows().find((r) => r.kind === 'log')!.message).toBe(logs[7].message)
  })

  it('drops the flush over ISSUES_LIMIT, counted per project, and keeps the telemetry', async () => {
    const seen: string[] = []
    t.env.ISSUES_LIMIT = { limit: async ({ key }: { key: string }) => (seen.push(key), { success: !key.endsWith('p1') }) } as unknown as Env['ISSUES_LIMIT']
    await send([{}])
    await send([{}], 'p2')
    expect(seen).toEqual(['houston:ISSUES_LIMIT:p1', 'houston:ISSUES_LIMIT:p2'])
    expect(rows().map((r) => r.project_id)).toEqual(['p2'])
    expect(t.streams.LOGS.sent).toHaveLength(2)
  })

  describe('a full project', () => {
    const fill = (n: number) => {
      const add = t.sqlite.prepare("INSERT INTO issues (id, project_id, service, env, kind, title, fingerprint_version, first_seen, last_seen, message) VALUES (?, 'p1', 'old', 'production', 'log', 't', 1, 0, 0, 'm')")
      for (let i = 0; i < n; i++) add.run(`x${i}`)
    }
    const count = () => (t.sqlite.prepare("SELECT COUNT(*) AS n FROM issues WHERE project_id = 'p1'").get() as { n: number }).n
    /** Counts the queries that read the size. */
    const sizeReads = () => {
      let n = 0
      const prepare = t.env.DB.prepare.bind(t.env.DB)
      t.env.DB.prepare = (sql: string) => {
        if (sql.startsWith('SELECT COUNT(*) AS n FROM issues')) n++
        return prepare(sql)
      }
      return () => n
    }

    it('skips new issues, updates known ones and says it is full', async () => {
      await send([{}])
      fill(MAX_ISSUES - 2)
      expect((await list()).capacity).toEqual({ issues: MAX_ISSUES - 1, max: MAX_ISSUES, full: false, fullProjects: [] })
      const reads = sizeReads()
      await send([{}])
      expect(reads()).toBe(0)
      // two new ones and room for one: the most frequent
      await send([{ type: 'Rare' }, { type: 'Often' }, { type: 'Often' }, {}])
      expect(reads()).toBe(1)
      expect(count()).toBe(MAX_ISSUES)
      expect(rows().map((r) => r.type)).toContain('Often')
      later(MIN)
      await send([{ type: 'Rare' }, {}])
      expect(reads()).toBe(1) // known to be full: not counted again for a while
      expect(count()).toBe(MAX_ISSUES)
      expect(rows().find((r) => r.type === 'Boom')).toMatchObject({ last_seen: NOW + MIN })
      expect(rows('issue_versions').every((v) => rows().some((r) => r.id === v.issue_id))).toBe(true)
      expect((await list()).capacity.full).toBe(true)
    })

    it('takes new ones again once there is room, and doesn’t affect other projects', async () => {
      fill(MAX_ISSUES)
      await send([{}])
      await send([{}], 'p2')
      expect(rows().filter((r) => r.project_id === 'p2')).toHaveLength(1)
      expect(count()).toBe(MAX_ISSUES)
      t.sqlite.prepare("DELETE FROM issues WHERE id = 'x0'").run()
      later(11 * MIN)
      await send([{}])
      expect(count()).toBe(MAX_ISSUES)
      expect(rows().some((r) => r.project_id === 'p1' && r.type === 'Boom')).toBe(true)
    })
  })
})

describe('resolve, regress, ignore', () => {
  const resolved = async () => {
    await send([{}])
    later(MIN)
    expect((await patch(only().id, 'resolved')).status).toBe(200)
    expect(only()).toMatchObject({ status: 'resolved', resolved_at: NOW + MIN, resolved_by: 'u1', pending_notice: null })
    later(MIN)
  }

  it('stays resolved for a version it was seen in, and says it is still occurring', async () => {
    await resolved()
    await send([{}])
    expect(only()).toMatchObject({ status: 'resolved', regressed_at: null, pending_notice: null, last_seen: NOW + 2 * MIN })
    expect((await detail(only().id)).issue).toMatchObject({ stillOccurring: true, version: 'v1', regressed: false })
    expect((await list('&status=resolved')).issues[0]).toMatchObject({ stillOccurring: true, count: 2 })
  })

  it.each([['a new version', 'v2'], ['no version', null]])('reopens as regressed for %s, once', async (_, version) => {
    await resolved()
    await send([{ version }])
    expect(only()).toMatchObject({ status: 'open', regressed_at: NOW + 2 * MIN, pending_notice: 'regressed' })
    expect((await list()).issues[0]).toMatchObject({ regressed: true, stillOccurring: false })
    t.sqlite.prepare('UPDATE issues SET pending_notice = NULL').run()
    await send([{ version }])
    expect(only()).toMatchObject({ status: 'open', pending_notice: null })
    // fixed again: that version is a known one now
    later(MIN)
    await patch(only().id, 'resolved')
    later(MIN)
    await send([{ version: version ?? 'v1' }])
    expect(only().status).toBe('resolved')
  })

  it('stays resolved for what happened before, even in a new version, which is then a known one', async () => {
    await resolved()
    await send([{ version: 'v2', at: NOW + 1000 }])
    expect(only().status).toBe('resolved')
    await send([{ version: 'v2' }])
    expect(only()).toMatchObject({ status: 'resolved', version: 'v2' })
  })

  it.each([
    [['v1', 'v2'], 'open'],
    [['v2', 'v1'], 'open'],
    [['v1', null], 'open'],
    [['v1', 'v1'], 'resolved'],
  ])('looks at every version in a flush: %j', async (versions, status) => {
    await resolved()
    await send(versions.map((version, i) => ({ version, at: NOW + 2 * MIN - 1000 + i })))
    expect(only().status).toBe(status)
  })

  it('an old error of a new version beside a recent one of a known version doesn’t reopen it', async () => {
    await resolved()
    await send([{ version: 'v2', at: NOW + 1000 }, { version: 'v1' }])
    expect(only().status).toBe('resolved')
  })

  it('an ignored issue counts on in silence', async () => {
    await send([{}])
    await patch(only().id, 'ignored')
    expect(only()).toMatchObject({ status: 'ignored', pending_notice: null })
    later(MIN)
    await send([{ version: 'v2' }, { version: null }])
    expect(only()).toMatchObject({ status: 'ignored', pending_notice: null, regressed_at: null, last_seen: NOW + MIN })
    expect(rows('issue_buckets')).toMatchObject([{ logs: 3 }])
  })

  it('reopening by hand clears the resolution and announces nothing; resolving twice keeps the first time', async () => {
    await resolved()
    await patch(only().id, 'resolved')
    expect(only().resolved_at).toBe(NOW + MIN)
    const r = await patch(only().id, 'open')
    expect(await r.json()).toMatchObject({ issue: { status: 'open', resolvedAt: null, regressed: false } })
    expect(only()).toMatchObject({ resolved_by: null, pending_notice: null })
  })
})

describe('the API', () => {
  it('needs a session, a project, and its own project’s issue', async () => {
    await send([{}])
    const id = only().id
    const anon = browser(t)
    for (const path of ['/issues', `/issues/${id}`, '/issue-alerts']) {
      expect((await anon(`${path}?project=one`)).status).toBe(401)
      expect((await user(path)).status).toBe(400)
      expect((await user(`${path}?project=nope`)).status).toBe(404)
      expect((await user(`${path}?project=one`)).status).toBe(200)
    }
    expect((await user(`/issues/${id}?project=two`)).status).toBe(404)
    expect((await patch(id, 'resolved', 'two')).status).toBe(404)
    expect((await patch('f'.repeat(32), 'resolved')).status).toBe(404)
    expect((await user('/issues/nope?project=one')).status).toBe(404)
    expect(only().status).toBe('open')
    expect((await user(`/issues/${id}?project=one`, { method: 'PATCH', body: { status: 'resolved' }, headers: { origin: 'https://elsewhere.example.com' } })).status).toBe(403)
  })

  it('refuses bad input', async () => {
    const code = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error]
    for (const [q, error] of [['status=nope', 'invalid_status'], ['service=', 'invalid_service'], [`env=${'x'.repeat(201)}`, 'invalid_env'], ['limit=0', 'invalid_limit'], ['limit=201', 'invalid_limit'], ['limit=1.5', 'invalid_limit'], ['last=31d', 'invalid_window'], ['last=x', 'invalid_window'], ['from=5', 'invalid_window']])
      expect(await code(await user(`/issues?project=one&${q}`))).toEqual([400, error])
    const id = 'f'.repeat(32)
    expect(await code(await user(`/issues/${id}?project=one&last=x`))).toEqual([400, 'invalid_window'])
    for (const body of [{}, { status: 'closed' }, { status: 'open', title: 'x' }, []]) expect(await code(await user(`/issues/${id}?project=one`, { method: 'PATCH', body }))).toEqual([400, 'invalid_issue'])
  })

  it('lists production by default when the project has it, else everything', async () => {
    await send([{ env: 'staging', service: 'web' }])
    expect((await list()).filters.env).toBe('*')
    await send([{}, { env: null }])
    const r = await list()
    expect(r.filters).toEqual({ status: 'open', service: null, env: 'production' })
    expect(r.issues.map((i) => i.env)).toEqual(['production'])
    expect(r.envs).toEqual([null, 'production', 'staging'])
    expect(r.services).toEqual(['api', 'web'])
    expect((await list('&env=')).issues.map((i) => i.env)).toEqual([null])
    expect((await list('&env=staging&service=web')).issues).toHaveLength(1)
    expect((await list('&env=*&service=web')).issues).toHaveLength(1)
  })

  it('counts the larger of logs and spans for each hour, in the window', async () => {
    const id = async () => only().id
    await send([{}, {}])
    await sendSpans([{}])
    const add = t.sqlite.prepare('INSERT INTO issue_buckets (issue_id, hour, logs, spans) VALUES (?, ?, ?, ?)')
    const hour = NOW - (NOW % HOUR_MS)
    add.run(await id(), hour - HOUR_MS, 1, 5)
    add.run(await id(), hour - 10 * DAY, 100, 0)
    const day = await list()
    expect(day.issues[0].count).toBe(7)
    expect(day.series.points).toBe(day.issues[0].spark.length)
    expect(day.issues[0].spark.slice(-2)).toEqual([5, 2])
    expect((await list('&last=30d')).issues[0].count).toBe(107)
    const d = await detail(await id())
    expect(d.count).toBe(7)
    expect(d.buckets).toEqual([{ hour: hour - HOUR_MS, logs: 1, spans: 5 }, { hour, logs: 2, spans: 1 }])
  })

  it('shows what was seen in the window, latest first, up to the limit, new ones marked', async () => {
    await send([{ type: 'Old', at: NOW - 3 * DAY }])
    await send([{ type: 'Old', at: NOW - HOUR_MS }, { type: 'New', at: NOW - 10 * MIN }, { type: 'Gone', at: NOW - 5 * DAY }])
    const r = await list()
    expect(r.issues.map((i) => [i.type, i.isNew])).toEqual([['New', true], ['Old', false]])
    expect(r.truncated).toBe(false)
    const one = await list('&limit=1')
    expect([one.issues.length, one.truncated]).toEqual([1, true])
    expect((await list('&last=30d')).issues).toHaveLength(3)
    expect((await list(`&from=${NOW - 6 * DAY}&to=${NOW - 4 * DAY}`)).issues.map((i) => i.type)).toEqual(['Gone'])
  })

  it('never lists a message or stack; the detail has them, with samples and versions', async () => {
    await send([{ stack: 'Boom: x\n    at total (/app/src/cart.ts:1:1)', trace: '0af7651916cd43dd8448eb211c80319c' }])
    later(MIN)
    await send([{ version: 'v2', stack: 'Boom: x\n    at total (/app/src/cart.ts:2:1)' }])
    const [item] = (await list()).issues
    for (const k of ['message', 'stack']) expect(item).not.toHaveProperty(k)
    const d = await detail(item.id)
    expect(d.issue).toMatchObject({ message: 'it broke', stack: expect.stringContaining('cart.ts:2:1'), resolvedBy: null })
    expect(d.versions.map((v) => v.version)).toEqual(['v2', 'v1'])
    expect(d.samples).toMatchObject([{ ts: NOW + MIN, version: 'v2', source: 'logs', traceId: null }, { ts: NOW, traceId: '0af7651916cd43dd8448eb211c80319c' }])
    await patch(item.id, 'resolved')
    expect((await detail(item.id)).issue.resolvedBy).toEqual({ id: 'u1', email: 'a@example.com' })
  })

  it('goes with its project', async () => {
    await send([{}])
    t.sqlite.prepare("DELETE FROM projects WHERE id = 'p1'").run()
    for (const table of ['issues', 'issue_versions', 'issue_buckets', 'issue_samples']) expect(rows(table)).toEqual([])
  })
})

describe('every project’s issues (?project=*)', () => {
  const all = async (query = '') => {
    const r = await user(`/issues?project=*${query}`)
    expect(r.status).toBe(200)
    return (await r.json()) as IssuesResponse
  }
  const one = { id: 'p1', name: 'One', slug: 'one' }
  const two = { id: 'p2', name: 'Two', slug: 'two' }

  it('merges the projects, latest seen first, each with its project and counts', async () => {
    await send([{ type: 'A', at: NOW - 4 * MIN }, { type: 'C', at: NOW - 2 * MIN }])
    await send([{ type: 'B', at: NOW - 3 * MIN }, { type: 'D', at: NOW - MIN }, { type: 'D', at: NOW - MIN }], 'p2')
    const r = await all()
    expect(r.issues.map((i) => [i.type, i.project, i.count])).toEqual([['D', two, 2], ['C', one, 1], ['B', two, 1], ['A', one, 1]])
    expect(r.truncated).toBe(false)
    expect(r.capacity).toEqual({ issues: 4, max: MAX_ISSUES, full: false, fullProjects: [] })
    const cut = await all('&limit=3')
    expect([cut.issues.map((i) => i.type), cut.truncated]).toEqual([['D', 'C', 'B'], true])
    expect((await all('&limit=4')).truncated).toBe(false)
  })

  it('shows each project in its own default environment, unless one is asked for', async () => {
    await send([{}, { env: 'staging' }])
    await send([{ env: 'dev', service: 'web' }], 'p2')
    const r = await all()
    expect(r.issues.map((i) => [i.project.slug, i.env]).sort()).toEqual([['one', 'production'], ['two', 'dev']])
    expect(r.filters).toEqual({ status: 'open', service: null, env: null })
    expect(r.envs).toEqual(['dev', 'production', 'staging'])
    expect(r.services).toEqual(['api', 'web'])
    const production = await all('&env=production')
    expect([production.filters.env, production.issues.map((i) => i.project.slug)]).toEqual(['production', ['one']])
    expect([(await all('&env=*')).filters.env, (await all('&env=*')).issues.length]).toEqual(['*', 3])
    expect((await all('&service=web')).issues.map((i) => i.project.slug)).toEqual(['two'])
  })

  it('names the projects that are full', async () => {
    const add = t.sqlite.prepare("INSERT INTO issues (id, project_id, service, env, kind, title, fingerprint_version, first_seen, last_seen, message) VALUES (?, 'p2', 'old', 'production', 'log', 't', 1, 0, 0, 'm')")
    for (let i = 0; i < MAX_ISSUES; i++) add.run(`x${i}`)
    await send([{}])
    expect((await all()).capacity).toEqual({ issues: MAX_ISSUES + 1, max: MAX_ISSUES, full: true, fullProjects: ['two'] })
    expect((await list()).capacity).toEqual({ issues: 1, max: MAX_ISSUES, full: false, fullProjects: [] })
  })

  it('is an empty list without projects', async () => {
    t.sqlite.prepare('DELETE FROM projects').run()
    expect(await all()).toMatchObject({ issues: [], truncated: false, filters: { env: null }, services: [], envs: [], capacity: { issues: 0, full: false } })
  })

  it('is for the list alone: an issue, triage and alert settings need one project', async () => {
    await send([{}])
    const id = only().id
    const answers = [await user(`/issues/${id}?project=*`), await patch(id, 'resolved', '*'), await user('/issue-alerts?project=*'), await user('/issue-alerts?project=*', { method: 'PUT', body: {} })]
    for (const r of answers) expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([400, 'project_required'])
    expect(only().status).toBe('open')
    expect((await browser(t)('/issues?project=*')).status).toBe(401)
    expect((await user('/issues?project=*&limit=0')).status).toBe(400)
  })

  it('answers a failure as the other routes do', async () => {
    t.env.DB.batch = async () => {
      throw new Error('D1 down')
    }
    const r = await user('/issues?project=*')
    expect([r.status, await r.json()]).toEqual([500, { error: 'internal' }])
  })

  it('reads each project’s page in the index’s order, sorting nothing', async () => {
    const seen: { sql: string; args: unknown[] }[] = []
    const batch = t.env.DB.batch.bind(t.env.DB)
    t.env.DB.batch = ((l: D1PreparedStatement[]) => (seen.push(...(l as unknown as typeof seen)), batch(l))) as typeof t.env.DB.batch
    await all('&env=production&service=api')
    expect(seen).toHaveLength(2)
    for (const s of seen) {
      const plan = (t.sqlite.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.args) as { detail: string }[]).map((r) => r.detail).join('\n')
      expect(plan).toContain('USING INDEX issues_project_status_seen')
      expect(plan).not.toContain('TEMP B-TREE')
    }
  })
})

describe('a row on screen finds its issue', () => {
  const STACK = 'Boom: order 7 failed\n' + '    at dep (/app/node_modules/dep/index.js:1:1)\n'.repeat(60) + '    at total (/app/src/cart.ts:1:1)'
  /** A sent row as Basin's API answers it: only the selected columns, null when absent, json as text, µs timestamps. */
  const wire = (signal: Signal, row: Record<string, unknown>) =>
    Object.fromEntries(
      rowColumns(signal).map((k) => {
        const v = row[k] ?? null
        if (v !== null && JSON_COLUMNS[signal].includes(k)) return [k, JSON.stringify(v)]
        return [k, k === 'ts' ? String(v).replace('Z', '000Z') : v]
      }),
    )
  const basin = (signal: Signal, sent: unknown[][]) =>
    vi.stubGlobal('fetch', async () =>
      Response.json({ success: true, errors: [], result: { rows: sent.flat().map((r) => wire(signal, r as Record<string, unknown>)), schema: [{ name: 'ts', descriptor: { type: { name: 'timestamp' } } }], metrics: {} } }),
    )
  const idOf = async (signal: 'logs' | 'spans', row: Record<string, unknown>) => {
    expect(row).not.toHaveProperty('project_id')
    return issueId(issueIdentity(signal, row, 'p1')!)
  }
  afterEach(() => vi.unstubAllGlobals())

  it.each<[string, Err]>([
    ['an exception with a long stack', { stack: STACK }],
    ['an exception by its message, without an environment', { message: 'order 7 "x" failed', env: null }],
    ['an error log', { type: null, message: 'job 12 failed for a@example.com', version: null }],
  ])('a log from the query API: %s', async (_, e) => {
    await send([e])
    basin('logs', t.streams.LOGS.sent)
    const res = await user('/query?project=one', { body: { signal: 'logs', timeRange: { last: '1h' } } })
    const [row] = ((await res.json()) as RowsResponse).rows
    expect(await idOf('logs', row)).toBe(only().id)
  })

  it('a span from the trace API', async () => {
    const trace = '0af7651916cd43dd8448eb211c80319c'
    await sendSpans([{ stack: STACK, trace }])
    basin('spans', t.streams.SPANS.sent)
    const [row] = ((await (await user(`/traces/${trace}?project=one&ts=${NOW}`)).json()) as TraceResponse).spans
    expect(await idOf('spans', row as Record<string, unknown>)).toBe(only().id)
  })

  it('a row from the tail', async () => {
    await send([{ stack: STACK }])
    const { project_id: _, ...row } = t.streams.LOGS.sent[0][0] as Record<string, unknown>
    expect(await idOf('logs', JSON.parse(JSON.stringify(row)))).toBe(only().id)
  })
})

describe('alert settings', () => {
  const put = (body: unknown, project = 'one') => user(`/issue-alerts?project=${project}`, { method: 'PUT', body })
  const get = async (project = 'one') => ((await (await user(`/issue-alerts?project=${project}`)).json()) as IssueAlertsResponse).alerts
  const NONE = { channelIds: [], includeLogs: false, env: null }
  beforeEach(() => void t.sqlite.prepare(`INSERT INTO channels (id, name, kind, config_json, created_at, updated_at) VALUES ('c1', 'Ops', 'email', '{"to":["a@example.com"]}', 0, 0), ('c2', 'Dev', 'email', '{"to":["a@example.com"]}', 0, 0)`).run())

  it('are off until set, are replaced whole, and belong to one project', async () => {
    expect(await get()).toEqual(NONE)
    const all = { channelIds: ['c1', 'c2'], includeLogs: true, env: 'production' }
    const r = await put({ ...all, channelIds: ['c2', 'c1', 'c1'] })
    expect([r.status, await r.json()]).toEqual([200, { alerts: all }])
    expect(await get()).toEqual(all)
    expect(await get('two')).toEqual(NONE)
    await put({ channelIds: ['c1'] })
    expect(await get()).toEqual({ ...NONE, channelIds: ['c1'] })
    t.sqlite.prepare("DELETE FROM channels WHERE id = 'c1'").run()
    expect(await get()).toEqual(NONE)
  })

  it('refuses unknown channels and bad bodies, changing nothing', async () => {
    const r = await put({ channelIds: ['c1', 'nope'] })
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([400, 'unknown_channel'])
    for (const body of [{ channelIds: 'c1' }, { includeLogs: 1 }, { env: '' }, { env: 'x'.repeat(201) }, { other: 1 }, { channelIds: Array.from({ length: 11 }, (_, i) => `c${i}`) }]) {
      const bad = await put(body)
      expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, 'invalid_alerts'])
    }
    expect(await get()).toEqual(NONE)
  })
})
