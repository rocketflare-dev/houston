// The cron's issue alerts end to end on the real migrations: errors in through /v1, `scheduled` run, Slack and Resend
// faked at fetch. Messages' formatting is in issues/notify.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../index'
import { createKey } from './api-keys'
import { CLEAR_BATCH, CLEAR_MAX_BATCHES, MAX_SHOWN, sendIssueNotices } from './issues/notify'
import { exporter, signedIn, testEnv, type TestEnv } from './test-app'

const NOW = Date.parse('2026-12-01T10:30:00Z')
const MIN = 60_000
const HOOK = 'https://hooks.slack.com/services/T000/B000/'

type Err = { message?: string; type?: string | null; version?: string; env?: string }
type Sent = { hook: string; text: string; blocks: { text: { text: string } }[] }

let t: TestEnv
let user: Awaited<ReturnType<typeof signedIn>>
let keys: Record<string, string>
let sent: Sent[]
let failing: Set<string>
let errors: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  sent = []
  failing = new Set()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const hook = String(url).slice(HOOK.length)
    if (failing.has(hook)) return new Response('no_service', { status: 404 })
    sent.push({ hook, ...(JSON.parse(String(init.body)) as Omit<Sent, 'hook'>) })
    return new Response('ok')
  })
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
  for (const c of ['c1', 'c2']) t.sqlite.prepare("INSERT INTO channels (id, name, kind, config_json, created_at, updated_at) VALUES (?, ?, 'slack', ?, 0, 0)").run(c, c, JSON.stringify({ url: HOOK + c }))
  keys = { one: (await createKey(t.env.DB, 'p1', 'k')).key, two: (await createKey(t.env.DB, 'p2', 'k')).key }
  user = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const attrs = (o: Record<string, string | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined).map(([key, v]) => ({ key, value: { stringValue: v } }))
async function record(list: Err[], project = 'one') {
  const resourceLogs = list.map((e) => ({
    resource: { attributes: attrs({ 'service.name': 'api', 'service.version': e.version ?? 'v1', 'deployment.environment.name': e.env ?? 'production' }) },
    scopeLogs: [{ logRecords: [{ timeUnixNano: `${Date.now()}000000`, severityNumber: 17, body: { stringValue: e.message ?? 'it broke' }, attributes: e.type === null ? [] : attrs({ 'exception.type': e.type ?? 'Boom', 'exception.message': e.message ?? 'it broke' }) }] }],
  }))
  expect((await exporter(t)('/v1/logs', { headers: { 'content-type': 'application/json', authorization: `Bearer ${keys[project]}` }, body: JSON.stringify({ resourceLogs }) })).status).toBe(200)
}
const alerts = async (body: object, project = 'one') => expect((await user(`/issue-alerts?project=${project}`, { method: 'PUT', body: { channelIds: ['c1'], ...body } })).status).toBe(200)
const issue = (where = '1') => t.sqlite.prepare(`SELECT * FROM issues WHERE ${where}`).get() as { id: string; status: string; pending_notice: string | null }
const pending = () => (t.sqlite.prepare('SELECT COUNT(*) AS n FROM issues WHERE pending_notice IS NOT NULL').get() as { n: number }).n
async function patch(id: string, status: string) {
  expect((await user(`/issues/${id}?project=one`, { method: 'PATCH', body: { status } })).status).toBe(200)
  vi.setSystemTime(Date.now() + 1000) // what comes next is after it
}
/** A minute later, a cron run; the messages it sent. */
async function cron() {
  vi.setSystemTime(Date.now() + MIN)
  sent = []
  const work: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void work.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  await worker.scheduled!({ scheduledTime: Date.now(), cron: '* * * * *', noRetry() {} } as ScheduledController, t.env, ctx)
  while (work.length) await Promise.all(work.splice(0))
  return sent
}
/** What a message says, all blocks together. */
const said = (m: Sent) => m.blocks.map((b) => b.text.text).join('\n')
/** Issues straight into D1, pending in the project's current round. */
function pile(n: number, o: { project?: string; from?: number; kind?: string; notice?: string } = {}) {
  const { project = 'p1', from = 0, kind = 'exception', notice = 'new' } = o
  const add = t.sqlite.prepare(`INSERT INTO issues (id, project_id, service, env, kind, title, fingerprint_version, first_seen, last_seen, message, pending_notice, notice_round)
    VALUES (?1, ?2, 'api', 'production', ?3, ?1, 1, 0, 0, 'm', ?4, COALESCE((SELECT notice_round FROM issue_alerts WHERE project_id = ?2), 0))`)
  for (let i = from; i < from + n; i++) add.run(`${project}-${i}`, project, kind, notice)
}

describe('issue alerts', () => {
  it('announces a new issue once, on every channel', async () => {
    await alerts({ channelIds: ['c1', 'c2'] })
    await record([{}])
    expect((await cron()).map((m) => m.hook).sort()).toEqual(['c1', 'c2'])
    expect(said(sent[0])).toContain(`/issues/${issue().id}?project=one`)
    expect(pending()).toBe(0)
    await record([{}])
    expect(await cron()).toEqual([])
  })

  it('announces a regression, of a log too, and not a known version still failing', async () => {
    await alerts({})
    await record([{ type: null }])
    expect(await cron()).toEqual([])
    await patch(issue().id, 'resolved')
    await record([{ type: null }])
    expect(await cron()).toEqual([])
    await record([{ type: null, version: 'v2' }])
    const [m] = await cron()
    expect(m.text).toContain('[REGRESSED]')
    expect(said(m)).toContain('v2')
    expect(await cron()).toEqual([])
  })

  it('announces new error logs only when asked to', async () => {
    await alerts({ includeLogs: true })
    await record([{ type: null }])
    expect(await cron()).toHaveLength(1)
    await alerts({ includeLogs: false })
    await record([{ type: null, message: 'another' }])
    expect(await cron()).toEqual([])
    // left out is done with: turning them on doesn't bring it back
    await alerts({ includeLogs: true })
    expect(await cron()).toEqual([])
  })

  it('keeps to the environment, for regressions too', async () => {
    await alerts({ env: 'production' })
    await record([{ env: 'staging' }, { env: '' }])
    expect(await cron()).toEqual([])
    await patch(issue("env = 'staging'").id, 'resolved')
    await record([{ env: 'staging', version: 'v2' }])
    expect(await cron()).toEqual([])
    expect(issue("env = 'staging'").status).toBe('open')
    await record([{ env: 'production' }])
    expect(await cron()).toHaveLength(1)
  })

  it.each(['ignored', 'resolved'])('says nothing about an issue %s before the run', async (status) => {
    await alerts({})
    await record([{}])
    await patch(issue().id, status)
    expect(await cron()).toEqual([])
  })

  it('never announces what was recorded while alerts were off', async () => {
    await record([{}])
    await cron()
    expect(pending()).toBe(0)
    // recorded since the last run, too, and turned off by the last channel going
    await record([{ type: 'Second' }])
    await alerts({})
    expect(await cron()).toEqual([])
    await alerts({ channelIds: [] })
    await record([{ type: 'Third' }])
    await alerts({})
    expect(await cron()).toEqual([])
    await record([{ type: 'Fourth' }])
    expect(await cron()).toHaveLength(1)
  })

  it('a change to settings that are on loses nothing', async () => {
    await alerts({})
    await record([{}])
    await alerts({ channelIds: ['c2'] })
    expect((await cron()).map((m) => m.hook)).toEqual(['c2'])
  })

  it('overlapping runs send once', async () => {
    await alerts({})
    await record([{}])
    await Promise.all([sendIssueNotices(t.env), sendIssueNotices(t.env), sendIssueNotices(t.env)])
    expect(sent).toHaveLength(1)
    expect(pending()).toBe(0)
  })

  it('a send that fails is logged, not tried again, and stops no other channel', async () => {
    await alerts({ channelIds: ['c1', 'c2'] })
    await record([{}])
    failing.add('c1')
    expect((await cron()).map((m) => m.hook)).toEqual(['c2'])
    expect(errors).toHaveBeenCalledWith('issue notify', 'p1', 'c1', expect.stringContaining('404'))
    failing.clear()
    expect(await cron()).toEqual([])
  })

  it('one project’s failure doesn’t reach another, and its notices wait', async () => {
    await alerts({})
    await alerts({ channelIds: ['c2'] }, 'two')
    await record([{}])
    await record([{}], 'two')
    t.sqlite.prepare("UPDATE channels SET config_json = 'not json' WHERE id = 'c1'").run()
    expect((await cron()).map((m) => m.hook)).toEqual(['c2'])
    t.sqlite.prepare("UPDATE channels SET config_json = ? WHERE id = 'c1'").run(JSON.stringify({ url: HOOK + 'c1' }))
    expect((await cron()).map((m) => m.hook)).toEqual(['c1'])
  })

  it('goes out when the monitors fail, and the monitors run when it fails', async () => {
    await alerts({})
    await record([{}])
    const prepare = t.env.DB.prepare.bind(t.env.DB)
    let broken = 'monitor_state'
    const ran: string[] = []
    t.env.DB.prepare = (sql: string) => {
      if (sql.includes(broken)) throw new Error('D1 down')
      ran.push(sql)
      return prepare(sql)
    }
    expect(await cron()).toHaveLength(1)
    broken = 'pending_notice'
    ran.length = 0
    await cron()
    expect(ran.some((sql) => sql.includes('monitor_state'))).toBe(true)
  })
})

describe('a storm', () => {
  const total = CLEAR_BATCH * CLEAR_MAX_BATCHES + 700

  it('is one message with the right count, cleared in bounded runs that announce nothing more', async () => {
    await alerts({})
    pile(total - 3)
    pile(3, { from: total, notice: 'regressed', kind: 'log' })
    pile(5, { from: total + 10, kind: 'log' }) // left out by the settings, and out of the count
    const [m, ...others] = await cron()
    expect(others).toEqual([])
    expect(m.blocks).toHaveLength(MAX_SHOWN + 2)
    expect(m.text).toContain(`3 regressed and ${(total - 3).toLocaleString('en')} new`)
    expect(said(m)).toContain(`and ${(total - MAX_SHOWN).toLocaleString('en')} more`)
    expect(m.blocks.slice(1, 5).map((b) => b.text.text.includes('REGRESSED'))).toEqual([true, true, true, false])
    expect(JSON.stringify(m).length).toBeLessThan(10_000)
    expect(pending()).toBe(705)
    // a leftover is no news, an issue recorded meanwhile is
    pile(1, { from: total + 100 })
    const [next] = await cron()
    expect(next.text).toContain(`[NEW] p1-${total + 100}`)
    expect(pending()).toBe(0)
    expect(await cron()).toEqual([])
  })

  it('left over from before alerts were on stays unannounced', async () => {
    pile(total)
    await cron()
    expect(pending()).toBe(700)
    await alerts({})
    expect(await cron()).toEqual([])
    expect(pending()).toBe(0)
  })

  it('in one project delays no other’s alert', async () => {
    await alerts({})
    await alerts({ channelIds: ['c2'] }, 'two')
    pile(total)
    pile(1, { project: 'p2' })
    expect((await cron()).map((m) => m.hook).sort()).toEqual(['c1', 'c2'])
    expect(await cron()).toEqual([])
  })
})
