import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HOUR_MS } from '../../../shared/issues/api'
import { testEnv, type TestEnv } from '../test-app'
import { BUCKET_BATCH, BUCKET_MAX_BATCHES, BUCKET_TTL_MS, ISSUE_BATCH, ISSUE_MAX_BATCHES, ISSUE_TTL_MS, pruneIssues, VERSION_BATCH, VERSION_CURSOR, VERSION_MAX_BATCHES, VERSION_TTL_MS } from './prune'
import { runIssues } from './run'
import { saveIssues } from './store'

const NOW = Date.UTC(2026, 11, 1, 12)
let t: TestEnv
beforeEach(() => {
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
})

const hex = (i: number) => i.toString(16).padStart(32, '0')
const addIssue = (i: number, lastSeen = NOW, o: { project?: string; status?: string } = {}) =>
  t.sqlite.prepare("INSERT INTO issues (id, project_id, service, kind, title, fingerprint_version, status, first_seen, last_seen, resolved_at, message) VALUES (?, ?, 'api', 'exception', 't', 1, ?, 0, ?, ?, 'm')").run(hex(i), o.project ?? 'p1', o.status ?? 'open', lastSeen, o.status === 'resolved' ? lastSeen : null)
const addVersion = (i: number, version: string, lastSeen: number) => t.sqlite.prepare('INSERT INTO issue_versions VALUES (?, ?, 0, ?)').run(hex(i), version, lastSeen)
const addBucket = (i: number, hour: number) => t.sqlite.prepare('INSERT INTO issue_buckets VALUES (?, ?, 1, 0)').run(hex(i), hour)
const count = (table: string) => (t.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
const versions = (i: number) => (t.sqlite.prepare('SELECT version FROM issue_versions WHERE issue_id = ? ORDER BY version').all(hex(i)) as { version: string }[]).map((r) => r.version)
const occurrence = (i: number, version: string, ts: number) => ({
  id: hex(i), service: 'api', env: null, kind: 'exception' as const, count: 1, first: ts, unversioned: null,
  latest: { ts, title: 't', message: 'm', source: 'logs' as const, version },
  versions: new Map([[version, { first: ts, last: ts }]]), hours: new Map([[ts - (ts % HOUR_MS), { logs: 1, spans: 0 }]]),
})

describe('hourly counts', () => {
  it('go once the whole hour is over 30 days old', async () => {
    addIssue(1)
    const edge = NOW - BUCKET_TTL_MS
    for (const h of [edge, edge - HOUR_MS, edge - 2 * HOUR_MS]) addBucket(1, h)
    expect((await pruneIssues(t.env.DB, NOW + 1)).buckets).toBe(2)
    expect((t.sqlite.prepare('SELECT hour FROM issue_buckets').all() as { hour: number }[]).map((r) => r.hour)).toEqual([edge])
  })

  it('go oldest first, so many a run', async () => {
    addIssue(1)
    const max = BUCKET_BATCH * BUCKET_MAX_BATCHES
    t.sqlite.prepare('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO issue_buckets SELECT ?, i, 1, 0 FROM n').run(max + 3, hex(1))
    expect((await pruneIssues(t.env.DB, NOW)).buckets).toBe(max)
    expect((t.sqlite.prepare('SELECT MIN(hour) AS h FROM issue_buckets').get() as { h: number }).h).toBe(max + 1)
    expect((await pruneIssues(t.env.DB, NOW)).buckets).toBe(3)
  })
})

describe('issues', () => {
  it('go 90 days after they were last seen, whatever their status or project, with what hangs off them', async () => {
    const old = NOW - ISSUE_TTL_MS - 1
    addIssue(1, old)
    addIssue(2, old, { status: 'resolved' })
    addIssue(3, old, { status: 'ignored', project: 'p2' })
    addIssue(4, NOW - ISSUE_TTL_MS)
    for (const i of [1, 2, 3, 4]) {
      addVersion(i, 'v1', NOW)
      addBucket(i, old - (old % HOUR_MS))
      t.sqlite.prepare("INSERT INTO issue_samples VALUES (?, 0, 0, 'logs', NULL, NULL, NULL)").run(hex(i))
    }
    expect(await pruneIssues(t.env.DB, NOW)).toMatchObject({ issues: 3 })
    expect(t.sqlite.prepare('SELECT id FROM issues').all()).toEqual([{ id: hex(4) }])
    for (const table of ['issue_versions', 'issue_samples']) expect(count(table)).toBe(1)
    expect(count('issue_buckets')).toBe(0)
  })

  it('go so many a run, and make room in a full project', async () => {
    const max = ISSUE_BATCH * ISSUE_MAX_BATCHES
    for (let i = 0; i < max + 1; i++) addIssue(i, 0)
    expect((await pruneIssues(t.env.DB, NOW)).issues).toBe(max)
    expect(count('issues')).toBe(1)
  })

  it('wait for their counts, which would go with them uncounted', async () => {
    addIssue(1, 0)
    addBucket(1, NOW)
    expect((await pruneIssues(t.env.DB, NOW)).issues).toBe(0)
  })

  it('seen again after they went are new', async () => {
    addIssue(1, 0, { status: 'ignored' })
    await pruneIssues(t.env.DB, NOW)
    await saveIssues(t.env.DB, 'p1', [occurrence(1, 'v1', NOW)], NOW)
    expect(t.sqlite.prepare('SELECT status, pending_notice FROM issues').get()).toEqual({ status: 'open', pending_notice: 'new' })
  })
})

describe('versions', () => {
  const old = NOW - VERSION_TTL_MS - 1

  it('go 90 days after they were last seen, but not from a resolved issue', async () => {
    addIssue(1)
    addIssue(2, NOW, { status: 'resolved' })
    for (const i of [1, 2]) {
      addVersion(i, 'old', old)
      addVersion(i, 'recent', NOW - VERSION_TTL_MS)
    }
    expect((await pruneIssues(t.env.DB, NOW)).versions).toBe(1)
    expect(versions(1)).toEqual(['recent'])
    expect(versions(2)).toEqual(['old', 'recent'])
  })

  it('so an old release failing again doesn’t reopen what was resolved', async () => {
    addIssue(1, NOW - 1, { status: 'resolved' })
    addVersion(1, 'old', old)
    await pruneIssues(t.env.DB, NOW)
    await saveIssues(t.env.DB, 'p1', [occurrence(1, 'old', NOW)], NOW)
    expect(t.sqlite.prepare('SELECT status FROM issues').get()).toEqual({ status: 'resolved' })
  })

  it('but one pruned before the issue was resolved counts as a new version', async () => {
    addIssue(1, NOW - 1)
    addVersion(1, 'old', old)
    await pruneIssues(t.env.DB, NOW)
    t.sqlite.prepare("UPDATE issues SET status = 'resolved', resolved_at = ?").run(NOW)
    await saveIssues(t.env.DB, 'p1', [occurrence(1, 'old', NOW + 1)], NOW + 1)
    expect(t.sqlite.prepare('SELECT status, pending_notice FROM issues').get()).toEqual({ status: 'open', pending_notice: 'regressed' })
  })

  it('are looked through a slice a run, on from the last and round again', async () => {
    const perIssue = 100
    const slice = VERSION_BATCH * VERSION_MAX_BATCHES
    const issues = slice / perIssue + 20
    for (let i = 0; i < issues; i++) addIssue(i)
    t.sqlite.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO issue_versions SELECT id, 'v' || i, 0, ? FROM issues, n").run(perIssue, NOW)
    addVersion(0, 'old', old)
    addVersion(issues - 1, 'old', old)
    expect((await pruneIssues(t.env.DB, NOW)).versions).toBe(1)
    expect(versions(0)).not.toContain('old')
    addVersion(0, 'old', old)
    expect((await pruneIssues(t.env.DB, NOW)).versions).toBe(1)
    expect(versions(issues - 1)).not.toContain('old')
    expect(t.sqlite.prepare('SELECT value FROM app_state WHERE key = ?').get(VERSION_CURSOR)).toEqual({ value: '' })
    expect((await pruneIssues(t.env.DB, NOW)).versions).toBe(1)
    expect(versions(0)).not.toContain('old')
  })
})

describe('the cron', () => {
  it('prunes once an hour, and also when the notices fail', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    addIssue(1, 0)
    await runIssues(t.env, NOW + 60_000)
    expect(count('issues')).toBe(1)
    const prepare = t.env.DB.prepare.bind(t.env.DB)
    t.env.DB.prepare = (sql: string) => {
      if (sql.includes('pending_notice')) throw new Error('D1 down')
      return prepare(sql)
    }
    await runIssues(t.env, NOW)
    expect(error).toHaveBeenCalled()
    expect(count('issues')).toBe(0)
    vi.restoreAllMocks()
  })
})
