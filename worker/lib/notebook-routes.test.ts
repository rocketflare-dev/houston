// POST /api/cube/agent/chat end to end on the real migrations: Workers AI faked at the binding (a scripted tool-call
// turn), Basin at fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browser, fakeBasin, signedIn, testEnv, type TestEnv } from './test-app'
import { clearCubeCache } from './cube/app'
import { DEFAULT_NOTEBOOK_MODEL } from './cube/agent'

let t: TestEnv
let b: Awaited<ReturnType<typeof signedIn>>
let basin: ReturnType<typeof fakeBasin>
let ai: { calls: { model: string; input: { messages: Record<string, unknown>[]; tools: unknown[] } }[]; answer: (n: number) => unknown }

const H = 3600_000
const call = (name: string, args: unknown) => ({ choices: [{ message: { content: 'Checking.', tool_calls: [{ id: `c-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] })
const done = (text: string) => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })
const QUERY = { measures: ['Spans.count'], dimensions: ['Spans.service'] }
const calls = () => t.sqlite.prepare('SELECT * FROM ask_calls ORDER BY id').all() as Record<string, unknown>[]

/** The chat's SSE events, after its stream has run (and the work it scheduled). */
async function chat(body: unknown, headers: Record<string, string> = {}, who = b) {
  const res = await who('/cube/agent/chat', { body, headers })
  const text = await res.text()
  await Promise.all(t.pending.splice(0))
  const events = res.headers.get('content-type')?.includes('event-stream')
    ? text
        .split('\n\n')
        .filter((s) => s.startsWith('data: '))
        .map((s) => JSON.parse(s.slice(6)) as { type: string; data: Record<string, unknown> })
    : []
  return { res, text, events }
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  clearCubeCache()
  ai = { calls: [], answer: (n) => (n === 1 ? call('execute_query', QUERY) : done('api has 3 spans.')) }
  const AI = { run: async (model: string, input: never) => (ai.calls.push({ model, input: structuredClone(input) }), ai.answer(ai.calls.length)) }
  t = testEnv({ AI: AI as unknown as Ai, NOTEBOOK_MODEL: '' })
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
  basin = fakeBasin(() => [{ 'Spans.service': 'api', 'Spans.count': 3 }])
  vi.stubGlobal('fetch', basin.fetch)
  b = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('access and input', () => {
  it('needs a session', async () => {
    expect((await browser(t)('/cube/agent/chat', { body: { message: 'hi' } })).status).toBe(401)
    expect(ai.calls).toHaveLength(0)
  })

  it('refuses a cookie write from a foreign origin', async () => {
    expect((await b('/cube/agent/chat', { body: { message: 'hi' }, headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })

  it('404s an unknown X-Houston-Project', async () => {
    const { res, text } = await chat({ message: 'hi' }, { 'X-Houston-Project': 'nope' })
    expect(res.status).toBe(404)
    expect(JSON.parse(text)).toMatchObject({ error: 'project_not_found' })
    expect(ai.calls).toHaveLength(0)
  })

  it('needs a message', async () => {
    for (const body of [{}, { message: '' }, { message: 'x'.repeat(4001) }]) {
      const { res, text } = await chat(body)
      expect(res.status).toBe(400)
      expect(JSON.parse(text)).toMatchObject({ error: 'invalid_message' })
    }
    expect(calls()).toHaveLength(0)
  })
})

describe('the agent', () => {
  it('streams a full tool-call turn: the query runs, its rows go back, the answer ends it', async () => {
    const { res, events } = await chat({ message: 'spans by service?' })
    expect(res.status).toBe(200)
    expect(events.map((e) => e.type)).toEqual(['text_delta', 'tool_use_start', 'tool_use_result', 'turn_complete', 'text_delta', 'done'])
    expect(events[2].data).toMatchObject({ name: 'execute_query' })
    expect(ai.calls).toHaveLength(2)
    expect(ai.calls[0].model).toBe(DEFAULT_NOTEBOOK_MODEL)
    const second = ai.calls[1].input.messages
    expect(second.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c-execute_query' })
    expect(String(second.at(-1)!.content)).toContain('"Spans.count":3')
  })

  it('bounds the agent’s query SQL by every project, the window and the ingest margin', async () => {
    await chat({ message: 'spans by service?' })
    expect(basin.queries).toHaveLength(1)
    const sql = basin.queries[0]
    expect(sql).toContain(`"project_id" IN ('p1', 'p2')`)
    expect(sql).toMatch(/"ts" >= TIMESTAMP '/)
    expect(sql).toMatch(/"ts" < TIMESTAMP '/)
    expect(sql).toMatch(/"__ingest_ts" >= TIMESTAMP '/)
  })

  it('keeps a scoped chat to its project, and says so in the system prompt', async () => {
    await chat({ message: 'spans?' }, { 'X-Houston-Project': 'two' })
    expect(basin.queries[0]).toContain(`"project_id" IN ('p2')`)
    expect(basin.queries[0]).not.toContain(`'p1'`)
    const system = String(ai.calls[0].input.messages[0].content)
    expect(system).toContain('`two`')
    expect(system).not.toContain('`one`')
  })

  it('takes its window from X-Houston-Range, snapped to the minute', async () => {
    const to = Date.UTC(2026, 10, 1, 12, 0, 30)
    await chat({ message: 'spans?' }, { 'X-Houston-Range': `from=${to - H}&to=${to}` })
    const sql = basin.queries[0]
    expect(sql).toContain(`"ts" >= TIMESTAMP '2026-11-01T11:00:00.000Z'`)
    expect(sql).toContain(`"ts" < TIMESTAMP '2026-11-01T12:01:00.000Z'`)
    expect(String(ai.calls[0].input.messages[0].content)).toContain('2026-11-01T12:01:00Z')
  })

  it('notes a dateRange past the window in the tool result', async () => {
    ai.answer = (n) => (n === 1 ? call('execute_query', { ...QUERY, timeDimensions: [{ dimension: 'Spans.ts', dateRange: 'last 30 days' }] }) : done('ok'))
    await chat({ message: 'last month?' }, { 'X-Houston-Range': 'last=1h' })
    expect(String(ai.calls[1].input.messages.at(-1)!.content)).toContain('[NOTE:')
  })

  it('logs the call as a notebook question, cross-project as NULL, with its turns and model time', async () => {
    await chat({ message: 'spans?' })
    expect(calls()).toEqual([expect.objectContaining({ user_id: 'u1', project_id: null, kind: 'notebook', outcome: 'ok', turns: 2, model: DEFAULT_NOTEBOOK_MODEL })])
    expect(calls()[0].ms).toEqual(expect.any(Number))
  })

  it('sends a model failure as an error event and logs it', async () => {
    ai.answer = () => {
      throw new Error('3040: capacity')
    }
    const { res, events } = await chat({ message: 'spans?' })
    expect(res.status).toBe(200)
    expect(events.map((e) => e.type)).toContain('error')
    expect(calls()[0]).toMatchObject({ outcome: 'error' })
  })

  it('uses NOTEBOOK_MODEL, and the model header only in dev', async () => {
    t.env.NOTEBOOK_MODEL = '@cf/acme/other'
    await chat({ message: 'q' })
    expect(ai.calls[0].model).toBe('@cf/acme/other')
    ai.calls = []
    await chat({ message: 'q' }, { 'X-Houston-Model': '@cf/acme/bench' })
    expect(ai.calls[0].model).toBe('@cf/acme/bench') // APP_URL is localhost: dev
    t.env.APP_URL = 'https://houston.example.com'
    ai.calls = []
    await chat({ message: 'q' }, { 'X-Houston-Model': '@cf/acme/bench' })
    expect(ai.calls[0].model).toBe('@cf/acme/other')
  })
})

describe('rate limit', () => {
  it('answers 429 with Retry-After past ASK_RATE_PER_MIN, counted apart from Ask', async () => {
    t.env.ASK_RATE_PER_MIN = '2'
    const now = Date.now()
    t.sqlite.prepare("INSERT INTO ask_calls (user_id, project_id, kind, at, model, outcome) VALUES ('u1', 'p1', 'ask', ?, 'm', 'ok')").run(now - 1000)
    t.sqlite.prepare("INSERT INTO ask_calls (user_id, project_id, kind, at, model, outcome) VALUES ('u1', 'p1', 'ask', ?, 'm', 'ok')").run(now - 1000)
    expect((await chat({ message: 'one' })).res.status).toBe(200)
    expect((await chat({ message: 'two' })).res.status).toBe(200)
    const { res, text } = await chat({ message: 'three' })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/)
    expect(JSON.parse(text)).toMatchObject({ error: 'rate_limited', retryAfter: expect.any(Number) })
  })
})
