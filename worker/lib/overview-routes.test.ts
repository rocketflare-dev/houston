// GET /api/overview on the real migrations.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IssuesResponse } from '../../shared/issues/api'
import { ATTENTION_ISSUES, type OverviewResponse } from '../../shared/overview'
import { utcDay } from './ingest-stats'
import { browser, signedIn, testEnv, type TestEnv } from './test-app'

const NOW = Date.parse('2026-12-01T10:30:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR

let t: TestEnv
let user: Awaited<ReturnType<typeof signedIn>>

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
  user = await signedIn(t, 'u1', 'a@example.com')
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const overview = async () => {
  const r = await user('/overview')
  expect(r.status).toBe(200)
  return (await r.json()) as OverviewResponse
}

/** Seen first and last so long ago (ms); three days and now by default, so not a new one. */
function issue(id: string, o: { p?: string; env?: string | null; status?: string; first?: number; last?: number; regressed?: number } = {}) {
  t.sqlite
    .prepare("INSERT INTO issues (id, project_id, service, env, kind, title, fingerprint_version, status, first_seen, last_seen, regressed_at, message) VALUES (?, ?, 'api', ?, 'log', ?, 1, ?, ?, ?, ?, 'secret text')")
    .run(id, o.p ?? 'p1', o.env === undefined ? 'production' : o.env, id, o.status ?? 'open', NOW - (o.first ?? 3 * DAY), NOW - (o.last ?? 0), o.regressed === undefined ? null : NOW - o.regressed)
}
function monitor(id: string, o: { p?: string; state?: string; since?: number; enabled?: boolean; mutedUntil?: number } = {}) {
  t.sqlite
    .prepare("INSERT INTO monitors (id, project_id, name, query_json, agg_fn, op, threshold, window_ms, interval_ms, enabled, muted_until, created_at, updated_at) VALUES (?, ?, ?, '{\"signal\":\"logs\",\"filters\":[]}', 'count', 'gt', 5, 300000, 300000, ?, ?, 0, 0)")
    .run(id, o.p ?? 'p1', id, o.enabled === false ? 0 : 1, o.mutedUntil ?? null)
  t.sqlite.prepare('INSERT INTO monitor_state (monitor_id, state, since, last_value, next_eval_at) VALUES (?, ?, ?, 7, 0)').run(id, o.state ?? 'ok', NOW - (o.since ?? HOUR))
}

describe('GET /api/overview', () => {
  it('needs a session, and no project', async () => {
    expect((await browser(t)('/overview')).status).toBe(401)
    expect((await user('/overview/nope')).status).toBe(404)
    expect(await overview()).toMatchObject({ window: { from: NOW - DAY, to: NOW }, recording: true, attention: { monitors: [], issues: [], moreIssues: 0 } })
  })

  it('is empty without projects', async () => {
    t.sqlite.prepare('DELETE FROM projects').run()
    expect(await overview()).toMatchObject({ projects: [], attention: { monitors: [], issues: [], moreIssues: 0 } })
  })

  it('says when issues are off', async () => {
    t.env.ISSUES = 'off'
    expect((await overview()).recording).toBe(false)
  })

  it('counts the issues each project’s list shows by default', async () => {
    issue('old')
    issue('new', { first: HOUR })
    issue('regressed', { regressed: 2 * DAY })
    issue('both', { first: 2 * HOUR, regressed: HOUR })
    issue('elsewhere', { env: 'staging', first: HOUR })
    issue('unseen', { last: 2 * DAY, regressed: 2 * DAY })
    issue('resolved', { status: 'resolved', first: HOUR })
    issue('ignored', { status: 'ignored', first: HOUR })
    // no production here, so every environment counts
    issue('dev', { p: 'p2', env: 'dev', first: HOUR })
    issue('none', { p: 'p2', env: null })
    const r = await overview()
    expect(r.projects.map((p) => [p.slug, p.issues])).toEqual([['one', { open: 4, new: 2, regressed: 2 }], ['two', { open: 2, new: 1, regressed: 0 }]])
    for (const p of r.projects) {
      const { issues } = (await (await user(`/issues?project=${p.slug}`)).json()) as IssuesResponse
      expect({ open: issues.length, new: issues.filter((i) => i.isNew).length, regressed: issues.filter((i) => i.regressed).length }).toEqual(p.issues)
    }
    expect(r.attention.issues.map((i) => i.id).sort()).toEqual(['both', 'dev', 'new', 'regressed'])
    expect(r.attention.issues.find((i) => i.id === 'both')).toMatchObject({ project: { id: 'p1', name: 'One', slug: 'one' }, isNew: true, regressed: true, service: 'api' })
    expect(JSON.stringify(r)).not.toContain('secret text')
  })

  it('lists the latest issues over the projects, and counts the rest', async () => {
    for (let i = 0; i < ATTENTION_ISSUES; i++) issue(`a${i}`, { first: HOUR, last: (2 * i + 1) * 1000 })
    for (let i = 0; i < ATTENTION_ISSUES; i++) issue(`b${i}`, { p: 'p2', first: HOUR, last: 2 * i * 1000 })
    issue('calm')
    const { issues, moreIssues } = (await overview()).attention
    expect(issues.map((i) => i.id)).toEqual(['b0', 'a0', 'b1', 'a1', 'b2', 'a2', 'b3', 'a3', 'b4', 'a4'])
    expect(moreIssues).toBe(ATTENTION_ISSUES)
  })

  it('counts the listed issues’ occurrences by the hour', async () => {
    issue('new', { first: 5 * HOUR })
    issue('b', { p: 'p2', regressed: HOUR })
    const start = NOW - (NOW % HOUR)
    const add = t.sqlite.prepare('INSERT INTO issue_buckets (issue_id, hour, logs, spans) VALUES (?, ?, ?, ?)')
    add.run('new', start, 3, 5)
    add.run('new', start - 2 * HOUR, 4, 0)
    add.run('new', start - 30 * HOUR, 100, 0)
    const { series, attention } = await overview()
    expect(series).toEqual({ from: start - DAY, stepMs: HOUR, points: 25 })
    const one = attention.issues.find((i) => i.id === 'new')!
    expect(one.count).toBe(9)
    expect(one.spark).toHaveLength(25)
    expect(one.spark.slice(-3)).toEqual([4, 0, 5])
    expect(attention.issues.find((i) => i.id === 'b')).toMatchObject({ count: 0, spark: Array(25).fill(0) })
  })

  it('lists enabled monitors that fire or fail, the longest first, muted ones marked', async () => {
    monitor('ok')
    monitor('no data', { state: 'no_data' })
    monitor('firing', { state: 'firing', since: HOUR })
    monitor('off', { state: 'firing', enabled: false })
    monitor('failing', { p: 'p2', state: 'error', since: 3 * HOUR })
    monitor('muted', { p: 'p2', state: 'firing', since: 2 * HOUR, mutedUntil: NOW + HOUR })
    monitor('was muted', { p: 'p2', state: 'firing', since: 4 * HOUR, mutedUntil: NOW - HOUR })
    const r = await overview()
    expect(r.projects.map((p) => p.monitors)).toEqual([{ total: 4, firing: 1, error: 0 }, { total: 3, firing: 2, error: 1 }])
    expect(r.attention.monitors.map((m) => [m.id, m.state, m.mutedUntil])).toEqual([['was muted', 'firing', null], ['failing', 'error', null], ['muted', 'firing', NOW + HOUR], ['firing', 'firing', null]])
    expect(r.attention.monitors[3]).toEqual({ id: 'firing', project: { id: 'p1', name: 'One', slug: 'one' }, name: 'firing', agg: { fn: 'count' }, op: 'gt', threshold: 5, windowMs: 300000, state: 'firing', since: NOW - HOUR, lastValue: 7, lastError: null, mutedUntil: null })
  })

  it('adds up what was received today (UTC), over the signals', async () => {
    const add = t.sqlite.prepare('INSERT INTO ingest_stats (project_id, day, signal, accepted, rejected, failed) VALUES (?, ?, ?, ?, ?, ?)')
    add.run('p1', utcDay(NOW), 'logs', 10, 1, 0)
    add.run('p1', utcDay(NOW), 'traces', 5, 0, 2)
    add.run('p1', utcDay(NOW) - DAY, 'logs', 1000, 0, 0)
    expect((await overview()).projects.map((p) => p.received)).toEqual([{ accepted: 15, rejected: 1, failed: 2 }, { accepted: 0, rejected: 0, failed: 0 }])
  })
})
