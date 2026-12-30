// Monitors and channels end to end on the real migrations: the API, and the cron against a fake Basin, with Slack and
// Resend faked at fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../index'
import { EVAL_LAG_MS, MAX_GROUPS, RESOLVED_HOLD_MS } from '../../shared/monitors'
import { fakeBasin, signedIn, testEnv, type TestEnv } from './test-app'
import { BUDGET_MS, MAX_PER_RUN, runMonitors } from './monitors/run'

const MIN = 60_000
const HOOK = 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstwxyz'

const ECHO = 'https://echo.example.com'
const ECHO_KEY = 'echoapp_abcdefghijklmnopqrstuvwxyz'
const echoChannel = { kind: 'echo', url: ECHO, key: ECHO_KEY, channel: '#alerts' }

let t: TestEnv
let admin: Awaited<ReturnType<typeof signedIn>>
let user: Awaited<ReturnType<typeof signedIn>>
let basin: ReturnType<typeof fakeBasin>
/** What the fake Basin answers for monitor queries: rows, or a Response (an error). */
let rows: Record<string, unknown>[] | Response
let slack: { url: string; body: unknown }[]
let slackStatus: number
/** A stand-in Echo: what was posted, and the cards it holds by key. */
let echo: { posts: Record<string, unknown>[]; keys: Set<unknown>; status: number }
let resend: { to: unknown; subject: string }[]
let logs: string[]

beforeEach(async () => {
  logs = []
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
  rows = [{ value: 0 }]
  slack = []
  slackStatus = 200
  resend = []
  echo = { posts: [], keys: new Set(), status: 200 }
  basin = fakeBasin((sql) => (sql.includes('date_bin') ? [{ bucket: '2026-11-28T10:00:00.000000Z', value: 0.5 }] : rows))
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    if (u.startsWith('https://hooks.slack.com/')) {
      slack.push({ url: u, body: JSON.parse(String(init?.body)) })
      return new Response(slackStatus === 200 ? 'ok' : 'no_service', { status: slackStatus })
    }
    if (u.startsWith(`${ECHO}/api/hooks/messaging/apps/v1/`)) {
      if (echo.status !== 200) return Response.json({ error: `secret answer ${ECHO_KEY}`, code: 'nope' }, { status: echo.status })
      if (new Headers(init?.headers).get('authorization') !== `Bearer ${ECHO_KEY}`) return Response.json({ error: 'no' }, { status: 401 })
      if (u.endsWith('/me')) return Response.json({ workspace: { name: 'W' }, app: { id: 'a', name: 'houston', mayNotify: true }, channels: [{ id: 'ch1', name: 'alerts' }, { id: 'ch2', name: 'deploys' }] })
      const post = JSON.parse(String(init?.body))
      echo.posts.push(post)
      const created = !echo.keys.has(post.key)
      echo.keys.add(post.key)
      return Response.json({ id: 'm', url: `${ECHO}/m`, created, notified: false })
    }
    if (u.startsWith('https://api.resend.com/')) {
      const b = JSON.parse(String(init?.body))
      resend.push({ to: b.to, subject: b.subject })
      return Response.json({ id: 'x' })
    }
    return basin.fetch(url, init)
  })
  admin = await signedIn(t, 'u1', 'root@example.com', true)
  user = await signedIn(t, 'u2', 'b@example.com')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const spec = { name: 'API errors', signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'api' }], agg: { fn: 'error_ratio' }, op: 'gt', threshold: 0.01, windowMs: 5 * MIN, intervalMs: MIN }

async function newChannel(config: unknown = { kind: 'email', to: ['ops@example.com'] }) {
  const r = await admin('/admin/channels', { body: { name: 'Ops', config } })
  expect(r.status).toBe(201)
  return ((await r.json()) as { channel: { id: string } }).channel.id
}
async function newMonitor(over: Record<string, unknown> = {}, as = user) {
  const r = await as('/monitors?project=one', { body: { ...spec, ...over } })
  expect(r.status).toBe(201)
  return ((await r.json()) as { monitor: { id: string } }).monitor.id
}
const state = (id: string) => t.sqlite.prepare('SELECT * FROM monitor_state WHERE monitor_id = ?').get(id) as Record<string, number | string | null>
const events = (id: string) => t.sqlite.prepare('SELECT * FROM alert_events WHERE monitor_id = ? ORDER BY id').all(id) as Record<string, unknown>[]
const makeDue = () => t.sqlite.prepare('UPDATE monitor_state SET next_eval_at = 0').run()

/** One cron run at `now`, waiting for the sends. */
async function cron(now = Date.now()) {
  const pending: Promise<unknown>[] = []
  const s = await runMonitors(t.env, (p) => void pending.push(p), now)
  await Promise.all(pending)
  return s
}

describe('access', () => {
  it('monitors need a session and a project', async () => {
    const anon = (await import('./test-app')).browser(t)
    expect((await anon('/monitors?project=one')).status).toBe(401)
    expect((await user('/monitors')).status).toBe(400)
    expect((await user('/monitors?project=nope')).status).toBe(404)
    expect((await user('/monitors?project=one')).status).toBe(200)
  })

  it('channel writes are admin only; everyone gets the picker list without addresses', async () => {
    expect((await user('/admin/channels', { body: { name: 'x', config: { kind: 'email', to: ['a@example.com'] } } })).status).toBe(404)
    expect((await user('/admin/channels')).status).toBe(404)
    await newChannel()
    const list = (await (await user('/channels')).json()) as { channels: Record<string, unknown>[] }
    expect(list.channels).toHaveLength(1)
    expect(JSON.stringify(list)).not.toContain('ops@example.com')
  })

  it('a monitor in another project is not found', async () => {
    const id = await newMonitor()
    expect((await user(`/monitors/${id}?project=two`)).status).toBe(404)
    expect((await user(`/monitors/${id}?project=one`)).status).toBe(200)
  })
})

describe('every project’s monitors (?project=*)', () => {
  type Listed = { monitors: { name: string; project: unknown; status: { state: string } }[] }

  it('lists them by name, each with its project', async () => {
    await newMonitor({ name: 'b' })
    expect((await user('/monitors?project=two', { body: { ...spec, name: 'A' } })).status).toBe(201)
    await newMonitor({ name: 'c' })
    const r = (await (await user('/monitors?project=*')).json()) as Listed
    expect(r.monitors.map((m) => [m.name, m.project])).toEqual([['A', { id: 'p2', name: 'Two', slug: 'two' }], ['b', { id: 'p1', name: 'One', slug: 'one' }], ['c', { id: 'p1', name: 'One', slug: 'one' }]])
    expect(r.monitors[0].status.state).toBe('ok')
    expect(((await (await user('/monitors?project=one')).json()) as Listed).monitors.map((m) => m.name)).toEqual(['b', 'c'])
    t.sqlite.prepare('DELETE FROM projects').run()
    expect(await (await user('/monitors?project=*')).json()).toEqual({ monitors: [] })
  })

  it('is for the list alone: every other route needs one project', async () => {
    const id = await newMonitor()
    const answers = [
      await user('/monitors?project=*', { body: spec }),
      await user('/monitors/test?project=*', { body: { spec } }),
      await user(`/monitors/${id}?project=*`),
      await user(`/monitors/${id}?project=*`, { method: 'PUT', body: spec }),
      await user(`/monitors/${id}?project=*`, { method: 'DELETE' }),
      await user(`/monitors/${id}/mute?project=*`, { body: {} }),
      await user(`/monitors/${id}/events?project=*`),
    ]
    for (const r of answers) expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([400, 'project_required'])
    expect((t.sqlite.prepare('SELECT COUNT(*) AS n FROM monitors').get() as { n: number }).n).toBe(1)
    expect((await (await import('./test-app')).browser(t)('/monitors?project=*')).status).toBe(401)
  })
})

describe('monitors CRUD', () => {
  it('creates, reads, replaces and deletes', async () => {
    const ch = await newChannel()
    const id = await newMonitor({ channelIds: [ch], groupBy: 'attr.http.route' })
    const got = (await (await user(`/monitors/${id}?project=one`)).json()) as { monitor: Record<string, unknown>; groups: unknown[] }
    expect(got.monitor).toMatchObject({ name: 'API errors', groupBy: 'http_route', channelIds: [ch], enabled: true, mutedUntil: null, status: { state: 'ok', lastEvalAt: null } })
    expect(got.groups).toEqual([])
    const put = await user(`/monitors/${id}?project=one`, { method: 'PUT', body: { ...spec, name: 'Renamed', threshold: 0.05 } })
    expect(put.status).toBe(200)
    expect(((await put.json()) as { monitor: Record<string, unknown> }).monitor).toMatchObject({ name: 'Renamed', threshold: 0.05, channelIds: [] })
    const list = (await (await user('/monitors?project=one')).json()) as { monitors: unknown[] }
    expect(list.monitors).toHaveLength(1)
    expect((await user(`/monitors/${id}?project=one`, { method: 'DELETE' })).status).toBe(200)
    expect((await user(`/monitors/${id}?project=one`)).status).toBe(404)
  })

  it('refuses bad specs and unknown channels', async () => {
    const bad = await user('/monitors?project=one', { body: { ...spec, filters: [{ field: 'nope', op: 'eq', value: 1 }] } })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { error: string }).error).toBe('invalid_monitor')
    expect((await user('/monitors?project=one', { body: { ...spec, windowMs: 1234 } })).status).toBe(400)
    const unk = await user('/monitors?project=one', { body: { ...spec, channelIds: ['nope'] } })
    expect(((await unk.json()) as { error: string }).error).toBe('unknown_channel')
  })

  it('mutes for a while or until unmuted', async () => {
    const id = await newMonitor()
    const r = (await (await user(`/monitors/${id}/mute?project=one`, { body: { forMs: 60 * MIN } })).json()) as { monitor: { mutedUntil: number } }
    expect(r.monitor.mutedUntil).toBeGreaterThan(Date.now() + 59 * MIN)
    expect((await user(`/monitors/${id}/mute?project=one`, { body: { forMs: -1 } })).status).toBe(400)
    expect(((await (await user(`/monitors/${id}/mute?project=one`, { body: {} })).json()) as { monitor: { mutedUntil: number } }).monitor.mutedUntil).toBeGreaterThan(Date.now() + 365 * 86400_000)
    expect(((await (await user(`/monitors/${id}/unmute?project=one`, { body: {} })).json()) as { monitor: { mutedUntil: null } }).monitor.mutedUntil).toBeNull()
  })

  it('deleting a channel takes it off its monitors', async () => {
    const ch = await newChannel()
    const id = await newMonitor({ channelIds: [ch] })
    expect((await admin(`/admin/channels/${ch}`, { method: 'DELETE' })).status).toBe(200)
    const got = (await (await user(`/monitors/${id}?project=one`)).json()) as { monitor: { channelIds: string[] } }
    expect(got.monitor.channelIds).toEqual([])
  })
})

describe('the cron', () => {
  it('runs a new monitor at once, over a window ending EVAL_LAG_MS back, and records the query', async () => {
    const id = await newMonitor()
    const now = Date.now()
    expect(await cron(now)).toMatchObject({ due: 1, evaluated: 1 })
    const sql = basin.queries.at(-1)!
    expect(sql).toContain(`"project_id" = 'p1'`)
    expect(sql).toContain(`"service" = 'api'`)
    expect(sql).toContain('severity_number')
    const s = state(id)
    expect(s.state).toBe('ok')
    expect(s.window_to).toBe(Math.floor(now / MIN) * MIN - EVAL_LAG_MS)
    expect(s.next_eval_at).toBe(Math.floor(now / MIN) * MIN + MIN)
    const stat = t.sqlite.prepare("SELECT * FROM query_stats WHERE kind = 'monitor'").all()
    expect(stat).toHaveLength(1)
    // not due again until the next minute
    expect(await cron(now)).toMatchObject({ due: 0 })
  })

  it('fires once, logs the email in dev, stays quiet while firing, resolves when the threshold is raised', async () => {
    const ch = await newChannel()
    const id = await newMonitor({ channelIds: [ch] })
    rows = [{ value: 0.2 }]
    await cron()
    expect(state(id).state).toBe('firing')
    expect(logs.some((l) => l.includes('[dev] monitor email to ops@example.com') && l.includes('[FIRING] API errors'))).toBe(true)
    expect(events(id).map((e) => [e.from_state, e.to_state, e.notice])).toEqual([[null, 'firing', 'firing']])
    // still bad: no second alert
    makeDue()
    logs.length = 0
    await cron()
    expect(logs.some((l) => l.includes('[dev] monitor email'))).toBe(false)
    expect(events(id)).toHaveLength(1)
    // raise the threshold: resolved, with a notice
    await user(`/monitors/${id}?project=one`, { method: 'PUT', body: { ...spec, threshold: 0.5, channelIds: [ch] } })
    await cron()
    expect(state(id).state).toBe('resolved')
    expect(logs.some((l) => l.includes('[RESOLVED] API errors'))).toBe(true)
    expect(events(id).map((e) => e.to_state)).toEqual(['firing', 'resolved'])
    // after the hold it settles to ok, silently
    makeDue()
    logs.length = 0
    await cron(Date.now() + RESOLVED_HOLD_MS + MIN)
    expect(state(id).state).toBe('ok')
    expect(logs.some((l) => l.includes('[dev] monitor email'))).toBe(false)
  })

  it('sends by Resend when there is a key, and to Slack', async () => {
    t.env.RESEND_API_KEY = 're_test'
    const email = await newChannel()
    const hook = await newChannel({ kind: 'slack', url: HOOK })
    await newMonitor({ channelIds: [email, hook] })
    rows = [{ value: 0.2 }]
    await cron()
    expect(resend).toEqual([{ to: ['ops@example.com'], subject: '[FIRING] API errors: 20%' }])
    expect(slack).toHaveLength(1)
    expect(slack[0].url).toBe(HOOK)
    expect(JSON.stringify(slack[0].body)).toContain('*FIRING* 20%')
  })

  it('Echo gets one card for an alert, changed until it resolves, and a new one for the next', async () => {
    const id = await newMonitor({ channelIds: [await newChannel(echoChannel)], renotifyMs: 30 * MIN })
    const T = 1_796_000_000_000
    const run = async (at: number, value: number) => {
      rows = [{ value }]
      makeDue()
      echo.posts.length = 0
      await cron(T + at * MIN)
      return echo.posts.map((p) => ({ label: (p.card as { status: { label: string } }).status.label, key: p.key, thread: p.threadKey, urgent: p.urgent, channel: p.channel }))
    }
    const key = `monitor:${id}:${T}`
    expect(await run(0, 0.2)).toEqual([{ label: 'Firing', key, urgent: true, channel: 'ch1' }])
    expect(state(id).alert_since).toBe(T)
    expect(await run(1, 0.3)).toEqual([])
    expect(await run(31, 0.3)).toEqual([{ label: 'Firing', key, channel: 'ch1' }, { label: 'Still firing', key: expect.stringContaining(key), channel: 'ch1' }])
    expect(await run(32, 0)).toEqual([{ label: 'Resolved', key, channel: 'ch1' }, { label: 'Resolved', key: expect.stringContaining(key), thread: key, channel: 'ch1' }])
    expect(state(id).alert_since).toBeNull()
    expect(await run(90, 0.2)).toEqual([{ label: 'Firing', key: `monitor:${id}:${T + 90 * MIN}`, urgent: true, channel: 'ch1' }])
  })

  it('an alert Echo never got is still told when it changes, and a failure says nothing of the answer', async () => {
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')))
    await newMonitor({ channelIds: [await newChannel(echoChannel)] })
    rows = [{ value: 0.2 }]
    echo.status = 404
    await cron()
    expect(errors.join()).toContain('Echo 404')
    expect(errors.join()).not.toMatch(/secret answer|echoapp_/)
    echo.status = 200
    rows = [{ value: 0 }]
    makeDue()
    await cron()
    // the card is new, so nothing follows it
    expect(echo.posts).toHaveLength(1)
  })

  it('editing what is measured ends the alert’s card too', async () => {
    const id = await newMonitor()
    rows = [{ value: 0.2 }]
    await cron()
    expect(state(id).alert_since).not.toBeNull()
    await user(`/monitors/${id}?project=one`, { method: 'PUT', body: { ...spec, windowMs: 10 * MIN } })
    expect(state(id).alert_since).toBeNull()
  })

  it('production without a Resend key fails the email: logged as an error, not as sent', async () => {
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')))
    const email = await newChannel()
    const id = await newMonitor({ channelIds: [email] })
    t.env.APP_URL = 'https://houston.example.com'
    rows = [{ value: 0.2 }]
    await cron()
    expect(state(id).state).toBe('firing')
    expect(resend).toEqual([])
    expect(logs.some((l) => l.includes('monitor email'))).toBe(false)
    expect(errors.some((l) => l.includes('notify') && l.includes('email_disabled'))).toBe(true)
  })

  it('a muted monitor changes state but sends nothing', async () => {
    const ch = await newChannel()
    const id = await newMonitor({ channelIds: [ch] })
    await user(`/monitors/${id}/mute?project=one`, { body: {} })
    rows = [{ value: 0.2 }]
    await cron()
    expect(state(id).state).toBe('firing')
    expect(logs.some((l) => l.includes('[dev] monitor email'))).toBe(false)
    expect(events(id)[0].notice).toBeNull()
  })

  it('a failed query sets error without touching the groups; recovery does not re-alert', async () => {
    const ch = await newChannel()
    const id = await newMonitor({ channelIds: [ch] })
    rows = [{ value: 0.2 }]
    await cron()
    rows = Response.json({ success: false, errors: [{ message: 'boom' }] }, { status: 500 })
    makeDue()
    expect(await cron()).toMatchObject({ failed: 1 })
    expect(state(id)).toMatchObject({ state: 'error', errors: 1 })
    expect(String(state(id).last_error)).toContain('unavailable')
    const since = state(id).since
    makeDue()
    await cron()
    expect(state(id)).toMatchObject({ state: 'error', errors: 2, since })
    expect(t.sqlite.prepare("SELECT state, open FROM monitor_groups WHERE monitor_id = ?").get(id)).toEqual({ state: 'firing', open: 1 })
    rows = [{ value: 0.2 }]
    makeDue()
    logs.length = 0
    await cron()
    expect(state(id)).toMatchObject({ state: 'firing', errors: 0, last_error: null })
    expect(logs.some((l) => l.includes('[dev] monitor email'))).toBe(false)
    expect(events(id).map((e) => [e.from_state, e.to_state])).toEqual([[null, 'firing'], ['firing', 'error'], ['error', 'firing']])
  })

  it('alerts per group, and resolves a group that leaves a count result', async () => {
    const ch = await newChannel()
    const id = await newMonitor({ channelIds: [ch], agg: { fn: 'count' }, threshold: 10, groupBy: 'http_route' })
    rows = [{ http_route: '/a', value: 50 }, { http_route: '/b', value: 2 }]
    await cron()
    expect(basin.queries.at(-1)).toMatch(/GROUP BY 1\nORDER BY "value" DESC\nLIMIT 20/)
    expect(state(id)).toMatchObject({ state: 'firing', last_value: 50 })
    expect(logs.filter((l) => l.includes('[dev] monitor email'))).toHaveLength(1)
    rows = []
    makeDue()
    await cron()
    const groups = t.sqlite.prepare('SELECT group_key, state, value FROM monitor_groups WHERE monitor_id = ? ORDER BY group_key').all(id)
    expect(groups).toEqual([{ group_key: '/a', state: 'resolved', value: 0 }])
    expect(state(id).state).toBe('resolved')
  })

  it('skips disabled monitors and bounds each run', async () => {
    const off = await newMonitor({ enabled: false })
    expect(await cron()).toMatchObject({ due: 0 })
    expect(state(off).last_eval_at).toBeNull()
    for (let i = 0; i < MAX_PER_RUN + 3; i++) t.sqlite.prepare(`INSERT INTO monitors (id, project_id, name, query_json, agg_fn, op, threshold, window_ms, interval_ms, created_at, updated_at) VALUES (?, 'p1', 'm', '{"signal":"logs","filters":[]}', 'count', 'gt', 1, 300000, 60000, 0, 0)`).run(`m${i}`)
    for (let i = 0; i < MAX_PER_RUN + 3; i++) t.sqlite.prepare(`INSERT INTO monitor_state (monitor_id, state, since, next_eval_at) VALUES (?, 'ok', 0, ?)`).run(`m${i}`, i)
    expect(await cron()).toMatchObject({ due: MAX_PER_RUN, evaluated: MAX_PER_RUN })
    // the longest-waiting went first; the rest are next
    expect(state(`m${MAX_PER_RUN + 2}`).last_eval_at).toBeNull()
    expect(await cron()).toMatchObject({ due: 3 })
    expect(BUDGET_MS).toBeLessThan(60_000)
  })

  it('the Worker’s scheduled handler runs it', async () => {
    const id = await newMonitor()
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
    await worker.scheduled!({ scheduledTime: Date.now(), cron: '* * * * *', noRetry() {} } as ScheduledController, t.env, ctx)
    while (pending.length) await Promise.all(pending.splice(0))
    expect(state(id).last_eval_at).not.toBeNull()
  })
})

describe('test now and the series', () => {
  it('evaluates a saved monitor against its state without changing it', async () => {
    const id = await newMonitor()
    rows = [{ value: 0.2 }]
    const r = (await (await user(`/monitors/${id}/test?project=one`, { body: {} })).json()) as { state: string; value: number; notices: number; transitions: unknown[] }
    expect(r).toMatchObject({ state: 'firing', value: 0.2, notices: 1 })
    expect(state(id).last_eval_at).toBeNull()
    expect(events(id)).toEqual([])
  })

  it('evaluates an unsaved spec, grouped, and says when the groups were cut', async () => {
    rows = Array.from({ length: MAX_GROUPS }, (_, i) => ({ service: `s${i}`, value: 0.5 }))
    const r = (await (await user('/monitors/test?project=one', { body: { spec: { ...spec, name: undefined, groupBy: 'service' } } })).json()) as { groups: unknown[]; truncated: boolean }
    expect(r.groups).toHaveLength(MAX_GROUPS)
    expect(r.truncated).toBe(true)
  })

  it('charts the value in buckets the size of the window', async () => {
    const id = await newMonitor()
    const r = (await (await user(`/monitors/${id}/series?project=one&hours=3`)).json()) as { bucketSeconds: number; buckets: unknown[]; meta: { from: number; to: number } }
    expect(r.bucketSeconds).toBe(300)
    expect(r.meta.to - r.meta.from).toBe(3 * 3_600_000)
    expect(basin.queries.at(-1)).toContain("date_bin(INTERVAL '300 seconds'")
    expect((await user(`/monitors/${id}/series?project=one&hours=5`)).status).toBe(400)
    // a 1-minute window charts 6 hours at most
    const one = (await (await user('/monitors/series?project=one', { body: { spec: { ...spec, windowMs: MIN }, hours: 24 } })).json()) as { bucketSeconds: number; meta: { from: number; to: number } }
    expect(one.bucketSeconds).toBe(60)
    expect(one.meta.to - one.meta.from).toBe(6 * 3_600_000)
  })

  it('lists events newest first', async () => {
    const id = await newMonitor()
    rows = [{ value: 0.2 }]
    await cron()
    rows = [{ value: 0 }]
    makeDue()
    await cron()
    const r = (await (await user(`/monitors/${id}/events?project=one`)).json()) as { events: { to: string }[] }
    expect(r.events.map((e) => e.to)).toEqual(['resolved', 'firing'])
  })
})

describe('channels', () => {
  it('never returns a webhook; an edit without one keeps it', async () => {
    const id = await newChannel({ kind: 'slack', url: HOOK })
    const list = await (await admin('/admin/channels')).text()
    expect(list).not.toContain('abcdefghijklmnop')
    expect(list).toContain('••••wxyz')
    const put = await admin(`/admin/channels/${id}`, { method: 'PUT', body: { name: 'Renamed', config: { kind: 'slack' } } })
    expect(put.status).toBe(200)
    expect(await put.text()).not.toContain('abcdefghijklmnop')
    const row = t.sqlite.prepare('SELECT name, config_json FROM channels WHERE id = ?').get(id) as { name: string; config_json: string }
    expect(row.name).toBe('Renamed')
    expect(JSON.parse(row.config_json).url).toBe(HOOK)
  })

  it('says what uses it: monitors, and projects by their issue alerts', async () => {
    const [id, other] = [await newChannel(), await newChannel()]
    await newMonitor({ channelIds: [id] })
    for (const p of ['one', 'two']) await user(`/issue-alerts?project=${p}`, { method: 'PUT', body: { channelIds: [id] } })
    const { channels } = (await (await admin('/admin/channels')).json()) as { channels: { id: string; monitors: number; issueProjects: number }[] }
    expect(channels.find((c) => c.id === id)).toMatchObject({ monitors: 1, issueProjects: 2 })
    expect(channels.find((c) => c.id === other)).toMatchObject({ monitors: 0, issueProjects: 0 })
  })

  it('refuses bad addresses and webhooks', async () => {
    expect(((await (await admin('/admin/channels', { body: { name: 'x', config: { kind: 'email', to: ['nope'] } } })).json()) as { error: string }).error).toBe('invalid_address')
    expect(((await (await admin('/admin/channels', { body: { name: 'x', config: { kind: 'slack', url: 'https://example.com/x' } } })).json()) as { error: string }).error).toBe('invalid_webhook')
  })

  it('sends a test, and reports a failed one without the URL', async () => {
    const id = await newChannel({ kind: 'slack', url: HOOK })
    expect((await admin(`/admin/channels/${id}/test`, { body: {} })).status).toBe(200)
    expect(slack).toHaveLength(1)
    slackStatus = 404
    const bad = await admin(`/admin/channels/${id}/test`, { body: {} })
    expect(bad.status).toBe(502)
    expect(await bad.text()).not.toContain('hooks.slack.com')
    const email = await newChannel()
    expect(((await (await admin(`/admin/channels/${email}/test`, { body: {} })).json()) as { result: string }).result).toBe('logged')
  })

  it('an Echo channel is checked with Echo, keeps its key, and never shows it', async () => {
    const id = await newChannel(echoChannel)
    const list = await (await admin('/admin/channels')).text()
    expect(list).toContain('••••wxyz')
    expect(list).toContain('"channel":"alerts"')
    expect(list + (await (await user('/channels')).text())).not.toContain('echoapp_')
    const stored = () => JSON.parse((t.sqlite.prepare('SELECT config_json FROM channels WHERE id = ?').get(id) as { config_json: string }).config_json)
    const put = (config: object) => admin(`/admin/channels/${id}`, { method: 'PUT', body: { name: 'Ops', config: { kind: 'echo', ...config } } })
    echo.status = 500 // a rename asks Echo nothing
    expect((await put({ url: ECHO + '/', channel: 'alerts' })).status).toBe(200)
    expect(stored()).toEqual({ url: ECHO, key: ECHO_KEY, channelId: 'ch1', channelName: 'alerts' })
    echo.status = 200
    expect((await put({ channel: 'deploys' })).status).toBe(200)
    expect(stored().channelId).toBe('ch2')
    // the key is never sent to an address it wasn't given for
    expect(((await (await put({ url: 'https://other.example.com', channel: 'alerts' })).json()) as { error: string }).error).toBe('echo_key_needed')
    expect((await admin(`/admin/channels/${id}/test`, { body: {} })).status).toBe(200)
    expect(echo.posts).toHaveLength(1)
  })

  it.each([
    [{ url: 'http://echo.example.com' }, 'invalid_echo_url'],
    [{ url: 'https://10.0.0.1' }, 'invalid_echo_url'],
    [{ url: 'https://0x7f.1' }, 'invalid_echo_url'],
    [{ url: 'https://[::1]' }, 'invalid_echo_url'],
    [{ url: 'https://db.internal' }, 'invalid_echo_url'],
    [{ url: 'https://echo' }, 'invalid_echo_url'],
    [{ url: 'https://me:pw@echo.example.com' }, 'invalid_echo_url'],
    [{ url: `${ECHO}:8443` }, 'invalid_echo_url'],
    [{ url: `${ECHO}/path` }, 'invalid_echo_url'],
    [{ key: '' }, 'echo_key_needed'],
    [{ key: 'echoapp_wrong' }, 'echo_refused'],
    [{ channel: '' }, 'echo_channel_needed'],
    [{ channel: 'secret' }, 'echo_channel_unknown'],
  ])('refuses an Echo channel with %o: %s', async (over, error) => {
    const r = await admin('/admin/channels', { body: { name: 'x', config: { ...echoChannel, ...over } } })
    expect(r.status).toBe(400)
    expect(await r.json()).toEqual({ error })
  })
})
