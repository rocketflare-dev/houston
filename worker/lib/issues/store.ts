// D1 for issues: the flush (one batch), the list and detail reads, triage, the alert settings and the cron's notices
// (pruning is prune.ts). What a flush and a cron run cost in rows is in CLAUDE.md; keep it there when a statement or an
// index changes.
import { ANY_ENV, DEFAULT_ENV, hourCount, HOUR_MS, issueSeries, MAX_ISSUES, type Issue, type IssueAlerts, type IssueBucket, type IssueListItem, type IssueResponse, type IssueSample, type IssuesResponse, type IssueStatus, type IssueVersion } from '../../../shared/issues/api'
import type { OverviewIssue, OverviewIssueCounts } from '../../../shared/overview'
import type { ProjectRef } from '../../../shared/types'
import type { IssueKind } from '../../../shared/issues/extract'
import { FINGERPRINT_VERSION } from '../../../shared/issues/fingerprint'
import type { Held } from './held'

const MINUTE = 60_000
export const SAMPLE_SLOTS = 20
/** Versions kept per issue, the latest seen: a sender whose version changes all the time can't grow the table. */
export const MAX_VERSIONS = 100

// --- the flush ---

/** The round a new notice joins: read in the transaction that sets it, so the cron either sees it or leaves it whole. */
const round = (project: string) => `COALESCE((SELECT notice_round FROM issue_alerts WHERE project_id = ${project}), 0)`

/** ?1 id, ?2 now, ?3 [[version or null, last ts], …]: reopens a resolved issue seen since in a version new to it. */
const REGRESS = `UPDATE issues SET status = 'open', regressed_at = ?2, pending_notice = 'regressed', notice_round = ${round('issues.project_id')}
WHERE id = ?1 AND status = 'resolved' AND EXISTS (
  SELECT 1 FROM json_each(?3) o
  WHERE o.value ->> 1 > issues.resolved_at
    AND (o.value ->> 0 IS NULL OR NOT EXISTS (SELECT 1 FROM issue_versions v WHERE v.issue_id = ?1 AND v.version = o.value ->> 0))
)`

const latest = (col: string) => `${col} = CASE WHEN excluded.last_seen >= last_seen THEN excluded.${col} ELSE ${col} END`
const UPSERT = `INSERT INTO issues (id, project_id, service, env, kind, type, title, culprit, fingerprint_version, version, first_seen, last_seen, pending_notice, notice_round, message, stack)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'new', ${round('?2')}, ?13, ?14)
ON CONFLICT (id) DO UPDATE SET
  ${['type', 'title', 'culprit', 'version', 'message', 'stack'].map(latest).join(',\n  ')},
  first_seen = min(first_seen, excluded.first_seen),
  last_seen = max(last_seen, excluded.last_seen)`

const VERSION = `INSERT INTO issue_versions (issue_id, version, first_seen, last_seen) VALUES (?, ?, ?, ?)
ON CONFLICT (issue_id, version) DO UPDATE SET first_seen = min(first_seen, excluded.first_seen), last_seen = max(last_seen, excluded.last_seen)`

const EVICT_VERSIONS = `DELETE FROM issue_versions WHERE issue_id = ?1
  AND version NOT IN (SELECT version FROM issue_versions WHERE issue_id = ?1 ORDER BY last_seen DESC LIMIT ${MAX_VERSIONS})`

const BUCKET = `INSERT INTO issue_buckets (issue_id, hour, logs, spans) VALUES (?, ?, ?, ?)
ON CONFLICT (issue_id, hour) DO UPDATE SET logs = logs + excluded.logs, spans = spans + excluded.spans`

// the first of a minute stands for it, so a constant error writes one a minute and not one a flush
const SAMPLE = `INSERT INTO issue_samples (issue_id, slot, ts, source, trace_id, span_id, version) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (issue_id, slot) DO UPDATE SET ts = excluded.ts, source = excluded.source, trace_id = excluded.trace_id, span_id = excluded.span_id, version = excluded.version
WHERE excluded.ts / ${MINUTE} > ts / ${MINUTE}`

/**
 * Writes a flush's issues (at most a few tens, in the order they matter) in one batch. `full`: the project is known to
 * be, so unknown issues are skipped uncounted; else it is counted when there are any. Two isolates flushing at once can
 * overshoot MAX_ISSUES by a flush.
 */
export async function saveIssues(db: D1Database, projectId: string, list: readonly Held[], now: number, full = false): Promise<{ saved: number; skipped: number }> {
  const { results } = await db
    .prepare('SELECT id, (SELECT COUNT(*) FROM issue_versions v WHERE v.issue_id = i.id) AS versions FROM issues i WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(list.map((e) => e.id)))
    .all<{ id: string; versions: number }>()
  const known = new Map(results.map((r) => [r.id, r.versions]))
  let room = 0
  if (!full && known.size < list.length) room = Math.max(0, MAX_ISSUES - (await countIssues(db, projectId)))
  const save = list.filter((e) => known.has(e.id) || room-- > 0)
  if (save.length) await db.batch(save.flatMap((e) => statements(db, projectId, e, known.get(e.id) ?? 0, now)))
  return { saved: save.length, skipped: list.length - save.length }
}

const countIssues = async (db: D1Database, projectId: string) => (await db.prepare('SELECT COUNT(*) AS n FROM issues WHERE project_id = ?').bind(projectId).first<{ n: number }>())?.n ?? 0

function statements(db: D1Database, projectId: string, e: Held, versions: number, now: number): D1PreparedStatement[] {
  const l = e.latest
  const seen: [string | null, number][] = [...e.versions].map(([v, s]) => [v, s.last])
  if (e.unversioned !== null) seen.push([null, e.unversioned])
  const minute = Math.floor(l.ts / MINUTE)
  return [
    // first: the versions below would make every version a known one
    db.prepare(REGRESS).bind(e.id, now, JSON.stringify(seen)),
    db
      .prepare(UPSERT)
      .bind(e.id, projectId, e.service, e.env, e.kind, l.type ?? null, l.title, l.culprit ?? null, FINGERPRINT_VERSION, l.version ?? null, e.first, l.ts, l.message, l.stack ?? null),
    ...[...e.versions].map(([v, s]) => db.prepare(VERSION).bind(e.id, v, s.first, s.last)),
    ...(versions + e.versions.size > MAX_VERSIONS ? [db.prepare(EVICT_VERSIONS).bind(e.id)] : []),
    ...[...e.hours].map(([h, n]) => db.prepare(BUCKET).bind(e.id, h, n.logs, n.spans)),
    db.prepare(SAMPLE).bind(e.id, minute % SAMPLE_SLOTS, l.ts, l.source, l.traceId ?? null, l.spanId ?? null, l.version ?? null),
  ]
}

// --- reads ---

type IssueRow = {
  id: string
  service: string
  env: string | null
  kind: string
  type: string | null
  title: string
  culprit: string | null
  version: string | null
  status: string
  first_seen: number
  last_seen: number
  resolved_at: number | null
  regressed_at: number | null
}

const COLUMNS = ['id', 'service', 'env', 'kind', 'type', 'title', 'culprit', 'version', 'status', 'first_seen', 'last_seen', 'resolved_at', 'regressed_at'].map((c) => `i.${c}`).join(', ')

const toIssue = (r: IssueRow): Issue => ({
  id: r.id,
  service: r.service,
  env: r.env,
  kind: r.kind as IssueKind,
  type: r.type,
  title: r.title,
  culprit: r.culprit,
  version: r.version,
  status: r.status as IssueStatus,
  firstSeen: r.first_seen,
  lastSeen: r.last_seen,
  resolvedAt: r.resolved_at,
  regressedAt: r.regressed_at,
  regressed: r.status === 'open' && r.regressed_at !== null,
  stillOccurring: r.status === 'resolved' && r.resolved_at !== null && r.last_seen > r.resolved_at,
})

/** env: a name, '' for none, ANY_ENV, or undefined for DEFAULT_ENV when the project has it. */
export type IssueFilter = { status: IssueStatus | 'all'; service?: string; env?: string; from: number; to: number; limit: number }

type EnvCount = { service: string; env: string | null; n: number }

/** Each project's services and environments with their sizes: one index row per issue, and nothing from the table. */
async function issueGroups(db: D1Database, projects: readonly ProjectRef[]): Promise<Map<string, EnvCount[]>> {
  const { results } = await db
    .prepare('SELECT project_id, service, env, COUNT(*) AS n FROM issues WHERE project_id IN (SELECT value FROM json_each(?)) GROUP BY project_id, service, env')
    .bind(JSON.stringify(projects.map((p) => p.id)))
    .all<EnvCount & { project_id: string }>()
  const by = new Map(projects.map((p): [string, EnvCount[]] => [p.id, []]))
  for (const { project_id, ...g } of results) by.get(project_id)!.push(g)
  return by
}

/** The environment a project's issues are shown in: the one asked for, else DEFAULT_ENV if it has that, else every one. */
const envOf = (asked: string | undefined, groups: readonly EnvCount[]) => asked ?? (groups.some((g) => g.env === DEFAULT_ENV) ? DEFAULT_ENV : ANY_ENV)

/** The issues of one project that a list shows, for WHERE: the one rule for what the list, and the overview's counts, cover. */
function shownWhere(projectId: string, f: Omit<IssueFilter, 'limit'>, groups: readonly EnvCount[]): { where: string; args: unknown[] } {
  const env = envOf(f.env, groups)
  const where = ['i.project_id = ?', f.status === 'all' ? "i.status IN ('open', 'resolved', 'ignored')" : 'i.status = ?', 'i.last_seen >= ?', 'i.first_seen <= ?']
  const args: unknown[] = [projectId, ...(f.status === 'all' ? [] : [f.status]), f.from, f.to]
  if (f.service !== undefined) where.push('i.service = ?') && args.push(f.service)
  if (env === '') where.push('i.env IS NULL')
  else if (env !== ANY_ENV) where.push('i.env = ?') && args.push(env)
  return { where: where.join(' AND '), args }
}

/** A statement per project in one round trip, each project's rows in its order. D1 refuses an empty batch. */
const perProject = async <T>(db: D1Database, projects: readonly ProjectRef[], stmt: (p: ProjectRef) => D1PreparedStatement): Promise<T[][]> =>
  projects.length ? (await db.batch<T>(projects.map(stmt))).map((r) => r.results) : []

/** Each project's rows, latest seen first, as one list in that order. */
const merged = <R extends { last_seen: number }>(projects: readonly ProjectRef[], rows: R[][]) =>
  projects.flatMap((project, i) => rows[i].map((r) => ({ ...r, project }))).sort((a, b) => b.last_seen - a.last_seen)

/** Issues on a page with their occurrences in a window: hourly buckets by primary key, so `rows` × hours at most. */
async function withCounts(db: D1Database, rows: readonly (IssueRow & { project: ProjectRef })[], w: { from: number; to: number }): Promise<{ items: IssueListItem[]; series: IssuesResponse['series'] }> {
  const series = issueSeries(w.from, w.to)
  const items = new Map(rows.map((r): [string, IssueListItem] => [r.id, { ...toIssue(r), project: r.project, count: 0, isNew: r.first_seen >= w.from, spark: new Array<number>(series.points).fill(0) }]))
  if (items.size) {
    const { results } = await db
      .prepare('SELECT issue_id, hour, logs, spans FROM issue_buckets WHERE issue_id IN (SELECT value FROM json_each(?)) AND hour >= ? AND hour < ?')
      .bind(JSON.stringify([...items.keys()]), series.from, w.to)
      .all<IssueBucket & { issue_id: string }>()
    for (const b of results) {
      const i = items.get(b.issue_id)!
      i.count += hourCount(b)
      i.spark[Math.floor((b.hour - series.from) / series.stepMs)] += hourCount(b)
    }
  }
  return { items: [...items.values()], series }
}

/**
 * The issues of one or more projects seen in a window, latest first, with their counts. The filters' values come from an
 * index alone. The page is read per project, so that each reads `limit` rows in the index's order and none are sorted.
 * `every`: the request was for every project, however many there are.
 */
export async function listIssues(db: D1Database, projects: readonly ProjectRef[], f: IssueFilter, every = false): Promise<Omit<IssuesResponse, 'recording'>> {
  const byProject = await issueGroups(db, projects)
  const groups = [...byProject.values()].flat()
  const size = (id: string) => byProject.get(id)!.reduce((a, g) => a + g.n, 0)
  const full = projects.filter((p) => size(p.id) >= MAX_ISSUES).map((p) => p.slug)

  const rows = merged(
    projects,
    await perProject<IssueRow>(db, projects, (p) => {
      const { where, args } = shownWhere(p.id, f, byProject.get(p.id)!)
      return db.prepare(`SELECT ${COLUMNS} FROM issues i WHERE ${where} ORDER BY i.last_seen DESC LIMIT ?`).bind(...args, f.limit + 1)
    }),
  )
  const { items, series } = await withCounts(db, rows.slice(0, f.limit), f)
  return {
    issues: items,
    truncated: rows.length > f.limit,
    window: { from: f.from, to: f.to },
    series,
    filters: { status: f.status, service: f.service ?? null, env: every ? (f.env ?? null) : envOf(f.env, groups) },
    services: [...new Set(groups.map((g) => g.service))].sort(),
    envs: [...new Set(groups.map((g) => g.env))].sort((a, b) => (a ?? '').localeCompare(b ?? '')),
    capacity: { issues: groups.reduce((a, g) => a + g.n, 0), max: MAX_ISSUES, full: full.length > 0, fullProjects: full },
  }
}

const NEW_OR_REGRESSED = '(i.first_seen >= ? OR i.regressed_at IS NOT NULL)'

/**
 * Every project's open issues in a window: how many its list shows by default, and of those the latest `limit` that are
 * new or regressed, with their occurrences (`more` counts the rest).
 */
export async function issueOverview(
  db: D1Database,
  projects: readonly ProjectRef[],
  w: { from: number; to: number },
  limit: number,
): Promise<{ counts: Map<string, OverviewIssueCounts>; attention: OverviewIssue[]; more: number; series: IssuesResponse['series'] }> {
  const byProject = await issueGroups(db, projects)
  const open = (p: ProjectRef) => shownWhere(p.id, { status: 'open', ...w }, byProject.get(p.id)!)
  const [counts, rows] = await Promise.all([
    perProject<OverviewIssueCounts & { attention: number }>(db, projects, (p) => {
      const { where, args } = open(p)
      return db
        .prepare(
          `SELECT COUNT(*) AS open, COUNT(CASE WHEN i.first_seen >= ? THEN 1 END) AS new, COUNT(i.regressed_at) AS regressed, COUNT(CASE WHEN ${NEW_OR_REGRESSED} THEN 1 END) AS attention
           FROM issues i WHERE ${where}`,
        )
        .bind(w.from, w.from, ...args)
    }),
    perProject<IssueRow>(db, projects, (p) => {
      const { where, args } = open(p)
      return db.prepare(`SELECT ${COLUMNS} FROM issues i WHERE ${where} AND ${NEW_OR_REGRESSED} ORDER BY i.last_seen DESC LIMIT ?`).bind(...args, w.from, limit)
    }),
  ])
  const { items, series } = await withCounts(db, merged(projects, rows).slice(0, limit), w)
  return {
    counts: new Map(projects.map((p, i) => [p.id, { open: counts[i][0].open, new: counts[i][0].new, regressed: counts[i][0].regressed }])),
    attention: items,
    more: Math.max(0, counts.reduce((n, [c]) => n + c.attention, 0) - items.length),
    series,
  }
}

export async function getIssue(db: D1Database, projectId: string, id: string): Promise<Issue | null> {
  const r = await db.prepare(`SELECT ${COLUMNS} FROM issues i WHERE i.id = ? AND i.project_id = ?`).bind(id, projectId).first<IssueRow>()
  return r && toIssue(r)
}

export async function issueDetail(db: D1Database, projectId: string, id: string, w: { from: number; to: number }): Promise<IssueResponse | null> {
  const r = await db
    .prepare(`SELECT ${COLUMNS}, i.message, i.stack, i.resolved_by, u.email FROM issues i LEFT JOIN users u ON u.id = i.resolved_by WHERE i.id = ? AND i.project_id = ?`)
    .bind(id, projectId)
    .first<IssueRow & { message: string; stack: string | null; resolved_by: string | null; email: string | null }>()
  if (!r) return null
  const [buckets, samples, versions] = await Promise.all([
    db.prepare('SELECT hour, logs, spans FROM issue_buckets WHERE issue_id = ? AND hour >= ? AND hour < ? ORDER BY hour').bind(id, w.from - (w.from % HOUR_MS), w.to).all<IssueBucket>(),
    db.prepare('SELECT ts, source, trace_id AS traceId, span_id AS spanId, version FROM issue_samples WHERE issue_id = ? ORDER BY ts DESC').bind(id).all<IssueSample>(),
    db.prepare('SELECT version, first_seen AS firstSeen, last_seen AS lastSeen FROM issue_versions WHERE issue_id = ? ORDER BY last_seen DESC').bind(id).all<IssueVersion>(),
  ])
  return {
    issue: { ...toIssue(r), message: r.message, stack: r.stack, resolvedBy: r.resolved_by ? { id: r.resolved_by, email: r.email ?? '' } : null },
    count: buckets.results.reduce((n, b) => n + hourCount(b), 0),
    window: w,
    buckets: buckets.results,
    samples: samples.results,
    versions: versions.results,
  }
}

// --- triage and alert settings ---

/**
 * Sets the status, by hand: an unsent notice goes, and so does the regression. Setting the one it has changes nothing,
 * so resolving twice keeps the first time. null: no such issue in the project.
 */
export async function setIssueStatus(db: D1Database, projectId: string, id: string, status: IssueStatus, userId: string, now = Date.now()): Promise<Issue | null> {
  const resolved = status === 'resolved'
  await db
    .prepare('UPDATE issues SET status = ?1, resolved_at = ?2, resolved_by = ?3, regressed_at = NULL, pending_notice = NULL WHERE id = ?4 AND project_id = ?5 AND status <> ?1')
    .bind(status, resolved ? now : null, resolved ? userId : null, id, projectId)
    .run()
  return getIssue(db, projectId, id)
}

export async function getIssueAlerts(db: D1Database, projectId: string): Promise<IssueAlerts> {
  const [row, channels] = await Promise.all([
    db.prepare('SELECT include_logs, env FROM issue_alerts WHERE project_id = ?').bind(projectId).first<{ include_logs: number; env: string | null }>(),
    db.prepare('SELECT channel_id FROM issue_channels WHERE project_id = ? ORDER BY channel_id').bind(projectId).all<{ channel_id: string }>(),
  ])
  return { channelIds: channels.results.map((c) => c.channel_id), includeLogs: !!row?.include_logs, env: row?.env ?? null }
}

/** Replaces the settings. Turning alerts on starts a round, so that nothing recorded while they were off is announced. */
export async function setIssueAlerts(db: D1Database, projectId: string, a: IssueAlerts, now = Date.now()): Promise<IssueAlerts> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO issue_alerts (project_id, include_logs, env, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET include_logs = excluded.include_logs, env = excluded.env, updated_at = excluded.updated_at`,
      )
      .bind(projectId, a.includeLogs ? 1 : 0, a.env, now),
    db.prepare('UPDATE issue_alerts SET notice_round = notice_round + 1 WHERE project_id = ?1 AND NOT EXISTS (SELECT 1 FROM issue_channels WHERE project_id = ?1)').bind(projectId),
    db.prepare('DELETE FROM issue_channels WHERE project_id = ?').bind(projectId),
    ...a.channelIds.map((c) => db.prepare('INSERT INTO issue_channels (project_id, channel_id) VALUES (?, ?)').bind(projectId, c)),
  ])
  return getIssueAlerts(db, projectId)
}

// --- the cron's notices (notify.ts) ---

export type NoticeKind = 'new' | 'regressed'
/** A project with notices pending, and what decides them. */
export type PendingProject = { id: string; slug: string; name: string; round: number; includeLogs: boolean; env: string | null }
/** What a message says about an issue: never its message or stack. */
export type NoticeIssue = { id: string; notice: NoticeKind; title: string; service: string; env: string | null; version: string | null; culprit: string | null }
export type Notices = { issues: NoticeIssue[]; regressed: number; new: number }

/** Projects with a notice pending: an index probe each, and nothing else when there are none. */
export async function pendingProjects(db: D1Database, limit: number): Promise<PendingProject[]> {
  const { results } = await db
    .prepare(
      `SELECT p.id, p.slug, p.name, a.env, COALESCE(a.include_logs, 0) AS include_logs, COALESCE(a.notice_round, 0) AS round
       FROM projects p LEFT JOIN issue_alerts a ON a.project_id = p.id
       WHERE EXISTS (SELECT 1 FROM issues i WHERE i.project_id = p.id AND i.pending_notice IS NOT NULL) LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string; slug: string; name: string; env: string | null; include_logs: number; round: number }>()
  return results.map(({ include_logs, ...p }) => ({ ...p, includeLogs: !!include_logs }))
}

/**
 * Takes the project's round: reads the first `show` notices its settings let through and how many there are in all,
 * and starts the next round, in one transaction. null: another run took it first. Regressions come first, then
 * exceptions, then logs, each latest seen first.
 */
export async function claimNotices(db: D1Database, p: PendingProject, show: number): Promise<Notices | null> {
  const [read, next] = await db.batch<{ id: string; notice: NoticeKind; title: string; service: string; env: string | null; version: string | null; culprit: string | null; regressed: number; total: number }>([
    db
      .prepare(
        `SELECT id, pending_notice AS notice, title, service, env, version, culprit, SUM(pending_notice = 'regressed') OVER () AS regressed, COUNT(*) OVER () AS total
         FROM issues
         WHERE project_id = ?1 AND notice_round = ?2 AND pending_notice IS NOT NULL
           AND (pending_notice = 'regressed' OR kind = 'exception' OR ?3) AND (?4 IS NULL OR env = ?4)
         ORDER BY pending_notice = 'regressed' DESC, kind = 'exception' DESC, last_seen DESC, id LIMIT ?5`,
      )
      .bind(p.id, p.round, p.includeLogs ? 1 : 0, p.env, show),
    db.prepare('UPDATE issue_alerts SET notice_round = notice_round + 1 WHERE project_id = ? AND notice_round = ?').bind(p.id, p.round),
  ])
  if (!next.meta.changes) return null
  const { regressed = 0, total = 0 } = read.results[0] ?? {}
  return { issues: read.results.map(({ regressed: _, total: __, ...i }) => i), regressed, new: total - regressed }
}

/** Clears up to `limit` notices of the rounds up to `through`. */
export async function clearNotices(db: D1Database, projectId: string, through: number, limit: number): Promise<number> {
  const r = await db
    .prepare('UPDATE issues SET pending_notice = NULL WHERE rowid IN (SELECT rowid FROM issues WHERE project_id = ? AND notice_round <= ? AND pending_notice IS NOT NULL LIMIT ?)')
    .bind(projectId, through, limit)
    .run()
  return r.meta.changes ?? 0
}
