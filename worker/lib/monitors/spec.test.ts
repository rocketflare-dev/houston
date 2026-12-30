// The real cron and API against the specs in spec/: tests drive them through the interleavings a model found, record
// what D1 and the channel hold after each step, and check that record with `spock trace`.
import 'vitest-spock/node/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTrace } from 'vitest-spock'
import { signedIn, testEnv, type TestEnv } from '../test-app'
import { runMonitors } from './run'

const { env } = (await import('node:' + 'process')) as { env: Record<string, string | undefined> }

/** The record against its spec, with spock: not on GitHub, where only the plain checks run. */
const conforms = async (trace: ReturnType<typeof createTrace>, spec: string, model: string) => {
  if (!env.GITHUB_ACTIONS) await expect(trace).toConformTo(spec, { model })
}

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 28, 12)
type Rows = Record<string, unknown>[]

let t: TestEnv
let user: Awaited<ReturnType<typeof signedIn>>
let id: string
/** Subjects of the emails sent, in order. */
let sent: string[]
/** Queries waiting for an answer. */
let asked: ((rows: Rows | 'fail') => void)[]

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  sent = []
  asked = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation((line) => {
    const m = /^\[dev\] monitor email to \S+: \[([A-Z ]+)\]/.exec(String(line))
    if (m) sent.push(m[1])
  })
  vi.stubGlobal('fetch', async () => {
    const rows = await new Promise<Rows | 'fail'>((r) => asked.push(r))
    if (rows === 'fail') return Response.json({ success: false, errors: [] }, { status: 500 })
    return Response.json({ success: true, errors: [], result: { rows, schema: [], metrics: {} } })
  })
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  t.sqlite.prepare(`INSERT INTO channels (id, name, kind, config_json, created_at, updated_at) VALUES ('c1', 'Ops', 'email', '{"to":["ops@example.com"]}', 0, 0)`).run()
  user = await signedIn(t, 'u1', 'root@example.com', true)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const spec = { name: 'Slow', signal: 'spans', filters: [], agg: { fn: 'avg', field: 'duration_ns' }, op: 'gt', threshold: 5, recovery: 3, windowMs: 5 * MIN, intervalMs: MIN, channelIds: ['c1'] }

async function create(over: Record<string, unknown> = {}) {
  const r = await user('/monitors?project=one', { body: { ...spec, ...over } })
  expect(r.status).toBe(201)
  id = ((await r.json()) as { monitor: { id: string } }).monitor.id
}
async function edit(over: Record<string, unknown>) {
  vi.setSystemTime(Date.now() + 1234)
  expect((await user(`/monitors/${id}?project=one`, { method: 'PUT', body: { ...spec, ...over } })).status).toBe(200)
}
const mute = async () => expect((await user(`/monitors/${id}/mute?project=one`, { body: {} })).status).toBe(200)

/** Starts a cron run at `at` and waits until its query is out; answer() lets it finish, sends included. */
async function start(at: number) {
  vi.setSystemTime(at)
  const pending: Promise<unknown>[] = []
  const n = asked.length
  const done = runMonitors(t.env, (p) => void pending.push(p), at)
  await vi.waitFor(() => expect(asked.length).toBe(n + 1), { interval: 1 })
  return async (value: number | null | 'fail') => {
    asked[n](value === 'fail' ? value : [{ value }])
    const s = await done
    await Promise.all(pending)
    return s
  }
}
const evaluate = async (at: number, value: number | null | 'fail') => (await start(at))(value)

const groups = () => t.sqlite.prepare('SELECT state, open FROM monitor_groups WHERE monitor_id = ?').all(id) as { state: string; open: number }[]
const monitorState = () => t.sqlite.prepare('SELECT state, errors FROM monitor_state WHERE monitor_id = ?').get(id)
const events = () => t.sqlite.prepare('SELECT to_state, notice FROM alert_events WHERE monitor_id = ? ORDER BY id').all(id)

describe('a cron run whose query is out (spec/monitor_cron.spock)', () => {
  const SPEC = 'spec/monitor_cron.spock'
  /** What D1 holds of the model's state. */
  const seen = () => {
    const g = groups()[0]
    const m = t.sqlite.prepare('SELECT enabled, muted_until FROM monitors WHERE id = ?').get(id) as { enabled: number; muted_until: number | null }
    const row = !g ? 'Missing' : g.state === 'no_data' ? { Lost: !!g.open } : { ok: 'Healthy', firing: 'Firing', resolved: 'Resolved' }[g.state]
    const { alert_since } = t.sqlite.prepare('SELECT alert_since FROM monitor_state WHERE monitor_id = ?').get(id) as { alert_since: number | null }
    return { row, since: alert_since !== null, enabled: !!m.enabled, muted: m.muted_until !== null }
  }

  it('is dropped when an edit changes what the monitor measures: it starts again from ok', async () => {
    await create()
    const trace = createTrace(seen())
    const answer = await start(T0)
    trace.step('claim', ['a'], seen())
    await edit({ filters: [{ field: 'service', op: 'eq', value: 'api' }] })
    trace.step('edit_measure', [], seen())
    await answer(9)
    trace.step('drop', ['a'], seen())
    expect(groups()).toEqual([])
    expect(sent).toEqual([])
    expect(events()).toEqual([])
    // what it measures now breaches: an alert of its own
    const next = await start(T0 + MIN)
    trace.step('claim', ['a'], seen())
    await next(9)
    trace.step('save', ['a'], seen())
    expect(sent).toEqual(['FIRING'])
    await conforms(trace, SPEC, 'fenced')
  })

  it('does not bring back an error an edit cleared', async () => {
    await create()
    const answer = await start(T0)
    await edit({ filters: [{ field: 'service', op: 'eq', value: 'api' }] })
    await answer('fail')
    expect(monitorState()).toEqual({ state: 'ok', errors: 0 })
    expect(events()).toEqual([])
  })

  it('is dropped when a later run has claimed the monitor: one alert', async () => {
    await create()
    const trace = createTrace(seen())
    const first = await start(T0 + 1000)
    trace.step('claim', ['a'], seen())
    const second = await start(T0 + MIN + 1000)
    trace.step('claim', ['b'], seen())
    // both answers are in before either saves
    await Promise.all([first(9), second(9)])
    // nobody looked between the two: its row is unknown
    const { enabled, muted } = seen()
    trace.step('drop', ['a'], { enabled, muted })
    trace.step('save', ['b'], seen())
    expect(sent).toEqual(['FIRING'])
    expect(events()).toEqual([{ to_state: 'firing', notice: 'firing' }])
    await conforms(trace, SPEC, 'fenced')
  })

  it('is dropped when an edit and a run came in the same interval, so next_eval_at is what it set', async () => {
    const hourly = { intervalMs: 60 * MIN }
    await create(hourly)
    const nextEval = () => (t.sqlite.prepare('SELECT next_eval_at AS at FROM monitor_state').get() as { at: number }).at
    const trace = createTrace(seen())
    const first = await start(T0 + 40_000)
    const boundary = nextEval()
    trace.step('claim', ['a'], seen())
    await edit({ ...hourly, filters: [{ field: 'service', op: 'eq', value: 'api' }] })
    trace.step('edit_measure', [], seen())
    const second = await start(T0 + MIN)
    expect(nextEval()).toBe(boundary)
    trace.step('claim', ['b'], seen())
    await first(9)
    trace.step('drop', ['a'], seen())
    expect(groups()).toEqual([])
    await second(1)
    trace.step('save', ['b'], seen())
    expect(sent).toEqual([])
    await conforms(trace, SPEC, 'fenced')
  })

  it('is dropped when the monitor is disabled', async () => {
    await create()
    const trace = createTrace(seen())
    const answer = await start(T0)
    trace.step('claim', ['a'], seen())
    await edit({ enabled: false })
    trace.step('set_enabled', [false], seen())
    await answer(9)
    trace.step('drop', ['a'], seen())
    expect(sent).toEqual([])
    await conforms(trace, SPEC, 'fenced')
  })

  it('sends nothing when the monitor was muted meanwhile, and still saves', async () => {
    await create()
    const trace = createTrace(seen())
    const answer = await start(T0)
    trace.step('claim', ['a'], seen())
    await mute()
    trace.step('set_muted', [true], seen())
    await answer(9)
    trace.step('save', ['a'], seen())
    expect(groups()).toEqual([{ state: 'firing', open: 1 }])
    expect(sent).toEqual([])
    expect(events()).toEqual([{ to_state: 'firing', notice: null }])
    await conforms(trace, SPEC, 'fenced')
  })

  it('undisturbed: fires, loses its data, resolves', async () => {
    await create()
    const trace = createTrace(seen())
    for (const [i, v] of [9, 9, null, 9, 1].entries()) {
      const answer = await start(T0 + i * MIN)
      trace.step('claim', ['a'], seen())
      await answer(v)
      trace.step('save', ['a'], seen())
    }
    expect(sent).toEqual(['FIRING', 'NO DATA', 'RESOLVED'])
    await conforms(trace, SPEC, 'fenced')
  })
})

describe('a group over time (spec/monitor_group.spock)', () => {
  const STATE: Record<string, string> = { ok: 'Ok', firing: 'Firing', resolved: 'Resolved', no_data: 'Lost' }
  const NOTICE: Record<string, string> = { FIRING: 'Alert', 'STILL FIRING': 'Reminder', RESOLVED: 'Recovery', 'NO DATA': 'Gone' }
  const VALUE = { Bad: 9, Between: 4, Good: 1, NoData: null }

  /** Evaluates each value an interval apart, `late` (0 or 1) seconds into its minute, and records what happened. */
  async function follow(intervalMs: number, steps: [keyof typeof VALUE, 0 | 1][]) {
    const trace = createTrace({ state: 'Ok', open: false, notice: 'Silent' })
    const notices: string[] = []
    for (const [i, [value, late]] of steps.entries()) {
      sent = []
      await evaluate(T0 + (i + 1) * intervalMs + late * 1000, VALUE[value])
      expect(sent.length).toBeLessThan(2)
      const [g] = groups()
      notices.push(sent.length ? NOTICE[sent[0]] : 'Silent')
      trace.step('evaluate', [value, late], { state: STATE[g.state], open: !!g.open, notice: notices.at(-1) })
    }
    return { trace, notices }
  }

  it('reminds every renotifyMs, however late in its minute each run is', async () => {
    await create({ intervalMs: 30 * MIN, renotifyMs: 60 * MIN })
    const { trace, notices } = await follow(30 * MIN, [['Bad', 1], ['Bad', 0], ['Bad', 0], ['Bad', 1], ['Bad', 0]])
    expect(notices).toEqual(['Alert', 'Silent', 'Reminder', 'Silent', 'Reminder'])
    await conforms(trace, 'spec/monitor_group.spock', 'reminders')
  })

  it('settles to ok when the hold is over, however late in its minute each run is', async () => {
    await create({ intervalMs: 5 * MIN, renotifyMs: null })
    const { trace } = await follow(5 * MIN, [['Bad', 0], ['Good', 1], ['Between', 0], ['Good', 0], ['Good', 0]])
    expect(groups()).toEqual([{ state: 'ok', open: 0 }])
    // hold: 15 min = 3 intervals; reminders are off, and none is due this early
    await conforms(trace, 'spec/monitor_group.spock', 'reminders')
  })

  it('holds between the thresholds, and through missing data', async () => {
    await create({ intervalMs: 5 * MIN })
    const { trace, notices } = await follow(5 * MIN, [['Between', 0], ['Bad', 0], ['Between', 1], ['NoData', 0], ['NoData', 0], ['Between', 0], ['Good', 0], ['Between', 0], ['Bad', 0]])
    expect(notices).toEqual(['Silent', 'Alert', 'Silent', 'Gone', 'Silent', 'Silent', 'Recovery', 'Silent', 'Alert'])
    await conforms(trace, 'spec/monitor_group.spock', 'no_reminders')
  })
})
