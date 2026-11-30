// POST /api/query/ask end to end on the real migrations: Workers AI faked at the binding, Basin at fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browser, fakeBasin, signedIn, testEnv, type TestEnv } from './test-app'
import { ASK_PER_MINUTE } from './ask/calls'
import { HINT_WINDOW } from './ask/context'
import { DEFAULT_MODEL } from '../ask'

let t: TestEnv
let b: Awaited<ReturnType<typeof signedIn>>
let basin: ReturnType<typeof fakeBasin>
let ai: { calls: { model: string; input: { messages: { role: string; content: string }[] } }[]; answer: (n: number) => unknown }

const GOOD = { signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'service', op: 'eq', value: 'checkout' }], search: '', agg: null, groupBy: [], explanation: 'Logs from checkout.' }
const toolAnswer = (args: unknown) => ({ choices: [{ message: { content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'build_query', arguments: JSON.stringify(args) } }] } }] })
const calls = () => t.sqlite.prepare('SELECT * FROM ask_calls ORDER BY id').all() as Record<string, unknown>[]
const askReq = (body: unknown, project = 'one') => b(`/query/ask?project=${project}`, { body })

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  ai = { calls: [], answer: () => toolAnswer(GOOD) }
  const AI = { run: async (model: string, input: never) => (ai.calls.push({ model, input }), ai.answer(ai.calls.length)) }
  t = testEnv({ AI: AI as unknown as Ai, AI_MODEL: '' })
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  basin = fakeBasin((sql) => (sql.includes('AS "count"') ? [{ value: 'fresh-svc', count: 5 }] : [{ attributes: '{"order.id":"o1"}', resource: '{}' }]))
  vi.stubGlobal('fetch', basin.fetch)
  b = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('access and input', () => {
  it('needs a session and a project', async () => {
    expect((await browser(t)('/query/ask?project=one', { body: { question: 'x' } })).status).toBe(401)
    expect((await b('/query/ask', { body: { question: 'x' } })).status).toBe(400)
    expect((await askReq({ question: 'x' }, 'nope')).status).toBe(404)
    expect(ai.calls).toHaveLength(0)
  })

  it('refuses writes from a foreign origin', async () => {
    expect((await b('/query/ask?project=one', { body: { question: 'x' }, headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })

  it('checks the question, signal, range and current query', async () => {
    for (const body of [{}, { question: '   ' }, { question: 'x'.repeat(501) }, { question: 'x', signal: 'metrics' }, { question: 'x', timeRange: { last: 'forever' } }, { question: 'x', current: { signal: 'logs' } }]) {
      const r = await askReq(body)
      expect(r.status, JSON.stringify(body)).toBe(400)
    }
    expect(ai.calls).toHaveLength(0)
  })
})

describe('answers', () => {
  it('returns the validated query and explanation without running it', async () => {
    const r = await askReq({ question: 'logs from checkout', timeZone: 'Europe/Dublin' })
    expect(r.status).toBe(200)
    const body = (await r.json()) as Record<string, any>
    expect(body.query).toEqual({ signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'service', op: 'eq', value: 'checkout' }] })
    expect(body.explanation).toBe('Logs from checkout.')
    expect(body.meta).toMatchObject({ model: DEFAULT_MODEL, repaired: false })
    // Basin saw only the hint lookups, never the proposed query
    expect(basin.queries.every((q) => q.includes('AS "count"') || q.includes('LIMIT 100'))).toBe(true)
    expect(calls()).toMatchObject([{ user_id: 'u1', project_id: 'p1', model: DEFAULT_MODEL, outcome: 'ok' }])
  })

  it('uses AI_MODEL, and ignores a model in the body outside dev', async () => {
    t.env.AI_MODEL = '@cf/acme/other'
    t.env.APP_URL = 'https://houston.example.com'
    await askReq({ question: 'x', model: '@cf/evil/expensive' })
    expect(ai.calls[0].model).toBe('@cf/acme/other')
    t.env.APP_URL = 'http://localhost:5299'
    await askReq({ question: 'x', model: '@cf/acme/bench' })
    expect(ai.calls[1].model).toBe('@cf/acme/bench')
  })

  it('puts cached facet values in the prompt, and fresh ones when the cache is cold', async () => {
    t.sqlite.prepare('INSERT INTO facet_cache (project_id, signal, field, window, values_json, computed_at) VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'logs', 'service', HINT_WINDOW, JSON.stringify([{ value: 'cached-svc', count: 9 }]), Date.now())
    await askReq({ question: 'x', signal: 'logs' })
    const prompt = ai.calls[0].input.messages[0].content
    expect(prompt).toContain('"cached-svc" ×9')
    expect(prompt).toContain('"fresh-svc" ×5') // severity etc. weren't cached
    expect(prompt).toContain('attr.order.id')
    expect(basin.queries.some((q) => q.includes("'cached-svc'"))).toBe(false)
    // and the fresh ones are cached now
    const n = basin.queries.length
    await askReq({ question: 'y', signal: 'logs' })
    expect(basin.queries.length).toBe(n)
  })

  it('still answers when Basin is down or not configured', async () => {
    vi.stubGlobal('fetch', async () => new Response('nope', { status: 503 }))
    expect((await askReq({ question: 'x' })).status).toBe(200)
    t.env.BASIN_SQL_TOKEN = ''
    expect((await askReq({ question: 'y' })).status).toBe(200)
  })

  it('repairs once, then answers 422 with a reason', async () => {
    ai.answer = (n) => toolAnswer(n === 1 ? { ...GOOD, filters: [{ field: 'nope', op: 'eq', value: 1 }] } : GOOD)
    const ok = await askReq({ question: 'x' })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { meta: { repaired: boolean } }).meta.repaired).toBe(true)

    ai.calls = []
    ai.answer = () => toolAnswer({ ...GOOD, filters: [{ field: 'nope', op: 'eq', value: 1 }] })
    const bad = await askReq({ question: 'x' })
    expect(bad.status).toBe(422)
    expect(await bad.json()).toMatchObject({ error: 'unanswerable', message: expect.stringContaining('nope') })
    expect(ai.calls).toHaveLength(2)
    expect(calls().map((c) => c.outcome)).toEqual(['repaired', 'failed'])
    expect(calls()[1].error).toContain('unknown field nope')
  })

  it('answers 422 with the model\'s reason when it says the question is not for this data', async () => {
    ai.answer = () => toolAnswer({ ...GOOD, unanswerable: 'That question is about the weather, not these logs.' })
    const r = await askReq({ question: 'will it rain tomorrow?' })
    expect(r.status).toBe(422)
    expect(await r.json()).toEqual({ error: 'unanswerable', message: 'That question is about the weather, not these logs.' })
    expect(ai.calls).toHaveLength(1)
    expect(calls()).toMatchObject([{ outcome: 'refused', error: 'That question is about the weather, not these logs.' }])
  })

  it('answers 503 when the model call fails or the model is unsupported', async () => {
    ai.answer = () => {
      throw new Error('capacity')
    }
    const r = await askReq({ question: 'x' })
    expect(r.status).toBe(503)
    expect(await r.json()).toEqual({ error: 'model_unavailable' })
    t.env.AI_MODEL = 'other/model'
    expect(await (await askReq({ question: 'x' })).json()).toEqual({ error: 'model_unsupported' })
    expect(calls().map((c) => c.outcome)).toEqual(['error', 'error'])
  })
})

describe('rate limit', () => {
  it(`allows ${ASK_PER_MINUTE} a minute per user, then 429 with Retry-After`, async () => {
    const now = Date.now()
    const ins = t.sqlite.prepare("INSERT INTO ask_calls (user_id, project_id, at, model, outcome) VALUES ('u1', 'p1', ?, 'm', 'ok')")
    for (let i = 0; i < ASK_PER_MINUTE; i++) ins.run(now - 30_000 + i)
    const r = await askReq({ question: 'x' })
    expect(r.status).toBe(429)
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(29)
    expect(await r.json()).toMatchObject({ error: 'rate_limited', retryAfter: expect.any(Number) })
    expect(ai.calls).toHaveLength(0)

    // per user: someone else isn't limited
    const other = await signedIn(t, 'u2', 'b@example.com')
    expect((await other('/query/ask?project=one', { body: { question: 'x' } })).status).toBe(200)
  })

  it('takes its limit from ASK_RATE_PER_MIN, and falls back to the default when it is invalid', async () => {
    t.env.ASK_RATE_PER_MIN = '2'
    expect((await askReq({ question: 'a' })).status).toBe(200)
    expect((await askReq({ question: 'b' })).status).toBe(200)
    expect((await askReq({ question: 'c' })).status).toBe(429)
    t.sqlite.prepare('DELETE FROM ask_calls').run()
    t.env.ASK_RATE_PER_MIN = 'lots'
    const ins = t.sqlite.prepare("INSERT INTO ask_calls (user_id, project_id, at, model, outcome) VALUES ('u1', 'p1', ?, 'm', 'ok')")
    for (let i = 0; i < ASK_PER_MINUTE - 1; i++) ins.run(Date.now() - 1000)
    expect((await askReq({ question: 'd' })).status).toBe(200)
    expect((await askReq({ question: 'e' })).status).toBe(429)
  })

  it('forgets calls older than a minute', async () => {
    const ins = t.sqlite.prepare("INSERT INTO ask_calls (user_id, project_id, at, model, outcome) VALUES ('u1', 'p1', ?, 'm', 'ok')")
    for (let i = 0; i < ASK_PER_MINUTE; i++) ins.run(Date.now() - 61_000)
    expect((await askReq({ question: 'x' })).status).toBe(200)
  })
})
