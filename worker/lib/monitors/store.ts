// D1 for monitors, their state and events, and channels. Plain prepared statements; specs are validated before here.
import type { Filter } from '../../../shared/query/ast'
import type { ProjectRef } from '../../../shared/types'
import type { EchoConfig } from './echo'
import type { GroupState, GroupStateName, MonitorSpec, MonitorStateName, Transition } from '../../../shared/monitors'

export type MonitorStatus = {
  state: MonitorStateName
  since: number
  lastValue: number | null
  lastEvalAt: number | null
  nextEvalAt: number
  windowFrom: number | null
  windowTo: number | null
  errors: number
  lastError: string | null
  /** When its open alert began; null with none open. */
  alertSince: number | null
}
export type Monitor = MonitorSpec & { id: string; projectId: string; mutedUntil: number | null; createdBy: string | null; createdAt: number; updatedAt: number; status: MonitorStatus }

type Row = {
  id: string
  project_id: string
  name: string
  query_json: string
  agg_fn: string
  agg_field: string | null
  group_by: string | null
  op: string
  threshold: number
  recovery: number | null
  window_ms: number
  interval_ms: number
  renotify_ms: number | null
  enabled: number
  muted_until: number | null
  created_by: string | null
  created_at: number
  updated_at: number
  channel_ids: string | null
  state: string
  since: number
  last_value: number | null
  last_eval_at: number | null
  next_eval_at: number
  window_from: number | null
  window_to: number | null
  errors: number
  last_error: string | null
  alert_since: number | null
}

const SELECT = `SELECT m.*, s.state, s.since, s.last_value, s.last_eval_at, s.next_eval_at, s.window_from, s.window_to, s.errors, s.last_error, s.alert_since,
  (SELECT json_group_array(channel_id) FROM monitor_channels WHERE monitor_id = m.id) AS channel_ids
FROM monitors m JOIN monitor_state s ON s.monitor_id = m.id`

function toMonitor(r: Row): Monitor {
  const q = JSON.parse(r.query_json) as { signal: MonitorSpec['signal']; filters: Filter[]; search?: string }
  return {
    id: r.id,
    projectId: r.project_id,
    name: r.name,
    signal: q.signal,
    filters: q.filters,
    ...(q.search && { search: q.search }),
    agg: r.agg_field ? { fn: r.agg_fn as MonitorSpec['agg']['fn'], field: r.agg_field } : { fn: r.agg_fn as MonitorSpec['agg']['fn'] },
    ...(r.group_by && { groupBy: r.group_by }),
    op: r.op as MonitorSpec['op'],
    threshold: r.threshold,
    recovery: r.recovery,
    windowMs: r.window_ms,
    intervalMs: r.interval_ms,
    renotifyMs: r.renotify_ms,
    enabled: !!r.enabled,
    channelIds: (JSON.parse(r.channel_ids ?? '[]') as string[]).sort(),
    mutedUntil: r.muted_until,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    status: {
      state: r.state as MonitorStateName,
      since: r.since,
      lastValue: r.last_value,
      lastEvalAt: r.last_eval_at,
      nextEvalAt: r.next_eval_at,
      windowFrom: r.window_from,
      windowTo: r.window_to,
      errors: r.errors,
      lastError: r.last_error,
      alertSince: r.alert_since,
    },
  }
}

export type ProjectMonitor = Monitor & { project: ProjectRef }

/** The projects' monitors, by name. */
export async function listMonitors(db: D1Database, projects: readonly ProjectRef[]): Promise<ProjectMonitor[]> {
  const { results } = await db
    .prepare(`${SELECT} WHERE m.project_id IN (SELECT value FROM json_each(?)) ORDER BY m.name COLLATE NOCASE, m.id`)
    .bind(JSON.stringify(projects.map((p) => p.id)))
    .all<Row>()
  const by = new Map(projects.map((p) => [p.id, p]))
  return results.map((r) => ({ ...toMonitor(r), project: by.get(r.project_id)! }))
}

export async function getMonitor(db: D1Database, projectId: string, id: string): Promise<Monitor | null> {
  const r = await db.prepare(`${SELECT} WHERE m.id = ? AND m.project_id = ?`).bind(id, projectId).first<Row>()
  return r ? toMonitor(r) : null
}

/** The ids in `ids` that aren't channels. */
export async function unknownChannels(db: D1Database, ids: string[]): Promise<string[]> {
  if (!ids.length) return []
  const { results } = await db.prepare(`SELECT id FROM channels WHERE id IN (${ids.map(() => '?').join(', ')})`).bind(...ids).all<{ id: string }>()
  const known = new Set(results.map((r) => r.id))
  return ids.filter((id) => !known.has(id))
}

const queryJson = (s: MonitorSpec) => JSON.stringify({ signal: s.signal, filters: s.filters, ...(s.search && { search: s.search }) })
const channelRows = (db: D1Database, id: string, ids: string[]) => ids.map((c) => db.prepare('INSERT INTO monitor_channels (monitor_id, channel_id) VALUES (?, ?)').bind(id, c))

/** A new monitor is due at once (the next cron run). */
export async function createMonitor(db: D1Database, projectId: string, s: MonitorSpec, userId: string, now = Date.now()): Promise<Monitor> {
  const id = crypto.randomUUID()
  await db.batch([
    db
      .prepare(
        `INSERT INTO monitors (id, project_id, name, query_json, agg_fn, agg_field, group_by, op, threshold, recovery, window_ms, interval_ms, renotify_ms, enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, projectId, s.name, queryJson(s), s.agg.fn, s.agg.field ?? null, s.groupBy ?? null, s.op, s.threshold, s.recovery, s.windowMs, s.intervalMs, s.renotifyMs, s.enabled ? 1 : 0, userId, now, now),
    db.prepare("INSERT INTO monitor_state (monitor_id, state, since, next_eval_at) VALUES (?, 'ok', ?, ?)").bind(id, now, now),
    ...channelRows(db, id, s.channelIds),
  ])
  return (await getMonitor(db, projectId, id))!
}

/**
 * Replaces the spec and makes the monitor due at once. When what it measures changes (query, aggregate, group-by,
 * window), the old group states mean nothing: they're dropped, with their open alerts, and it starts again from ok.
 * Either way an evaluation under way loses its claim: it was of the old spec.
 */
export async function updateMonitor(db: D1Database, projectId: string, id: string, s: MonitorSpec, now = Date.now()): Promise<Monitor | null> {
  const old = await getMonitor(db, projectId, id)
  if (!old) return null
  const measure = (m: MonitorSpec) => JSON.stringify([queryJson(m), m.agg.fn, m.agg.field ?? null, m.groupBy ?? null, m.windowMs])
  const reset = measure(old) !== measure(s)
  await db.batch([
    db
      .prepare(
        `UPDATE monitors SET name = ?, query_json = ?, agg_fn = ?, agg_field = ?, group_by = ?, op = ?, threshold = ?, recovery = ?, window_ms = ?, interval_ms = ?, renotify_ms = ?, enabled = ?, updated_at = ?
         WHERE id = ? AND project_id = ?`,
      )
      .bind(s.name, queryJson(s), s.agg.fn, s.agg.field ?? null, s.groupBy ?? null, s.op, s.threshold, s.recovery, s.windowMs, s.intervalMs, s.renotifyMs, s.enabled ? 1 : 0, now, id, projectId),
    reset
      ? db.prepare("UPDATE monitor_state SET state = 'ok', since = ?, last_value = NULL, next_eval_at = ?, claim = claim + 1, errors = 0, last_error = NULL, alert_since = NULL WHERE monitor_id = ?").bind(now, now, id)
      : db.prepare('UPDATE monitor_state SET next_eval_at = ?, claim = claim + 1 WHERE monitor_id = ?').bind(now, id),
    ...(reset ? [db.prepare('DELETE FROM monitor_groups WHERE monitor_id = ?').bind(id)] : []),
    db.prepare('DELETE FROM monitor_channels WHERE monitor_id = ?').bind(id),
    ...channelRows(db, id, s.channelIds),
  ])
  return getMonitor(db, projectId, id)
}

export async function deleteMonitor(db: D1Database, projectId: string, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM monitors WHERE id = ? AND project_id = ?').bind(id, projectId).run()
  return res.meta.changes > 0
}

/** until null: unmute. */
export async function setMuted(db: D1Database, projectId: string, id: string, until: number | null, now = Date.now()): Promise<boolean> {
  const res = await db.prepare('UPDATE monitors SET muted_until = ?, updated_at = ? WHERE id = ? AND project_id = ?').bind(until, now, id, projectId).run()
  return res.meta.changes > 0
}

type GroupRow = { group_key: string; state: string; since: number; value: number | null; open: number; notified_at: number | null; seen_at: number }
export type Group = GroupState & { key: string }

export async function listGroups(db: D1Database, monitorId: string): Promise<Group[]> {
  const { results } = await db.prepare('SELECT * FROM monitor_groups WHERE monitor_id = ? ORDER BY group_key').bind(monitorId).all<GroupRow>()
  return results.map((r) => ({ key: r.group_key, state: r.state as GroupStateName, since: r.since, value: r.value, open: !!r.open, notifiedAt: r.notified_at, seenAt: r.seen_at }))
}

export type AlertEvent = { id: number; group: string | null; at: number; from: string | null; to: string; value: number | null; threshold: number; windowFrom: number; windowTo: number; notice: string | null; error: string | null }

export async function listEvents(db: D1Database, monitorId: string, limit = 100, before?: number): Promise<AlertEvent[]> {
  const { results } = await db
    .prepare('SELECT * FROM alert_events WHERE monitor_id = ? AND at < ? ORDER BY at DESC, id DESC LIMIT ?')
    .bind(monitorId, before ?? Number.MAX_SAFE_INTEGER, limit)
    .all<{ id: number; group_key: string | null; at: number; from_state: string | null; to_state: string; value: number | null; threshold: number; window_from: number; window_to: number; notice: string | null; error: string | null }>()
  return results.map((r) => ({ id: r.id, group: r.group_key, at: r.at, from: r.from_state, to: r.to_state, value: r.value, threshold: r.threshold, windowFrom: r.window_from, windowTo: r.window_to, notice: r.notice, error: r.error }))
}

// --- the cron ---

/** claim: the latest one when the monitor was listed; `claim` takes the next. */
export type DueMonitor = Monitor & { projectSlug: string; projectName: string; claim: number }

/** Enabled monitors due now, the longest-waiting first (shared/monitors.ts pickDue, in SQL). */
export async function dueMonitors(db: D1Database, now: number, limit: number): Promise<DueMonitor[]> {
  const { results } = await db
    .prepare(`${SELECT.replace('SELECT m.*', 'SELECT m.*, s.claim, p.slug AS project_slug, p.name AS project_name')} JOIN projects p ON p.id = m.project_id WHERE m.enabled = 1 AND s.next_eval_at <= ? ORDER BY s.next_eval_at LIMIT ?`)
    .bind(now, limit)
    .all<Row & { project_slug: string; project_name: string; claim: number }>()
  return results.map((r) => ({ ...toMonitor(r), projectSlug: r.project_slug, projectName: r.project_name, claim: r.claim }))
}

/** Takes a due monitor and moves next_eval_at on: the claim to save under, or null if a run or an edit came first. */
export async function claim(db: D1Database, m: Pick<DueMonitor, 'id' | 'claim'>, next: number): Promise<number | null> {
  const res = await db.prepare('UPDATE monitor_state SET next_eval_at = ?, claim = claim + 1 WHERE monitor_id = ? AND claim = ?').bind(next, m.id, m.claim).run()
  return res.meta.changes > 0 ? m.claim + 1 : null
}

/** Muted now: an evaluation asks after its query, which can take long enough for someone to mute it. */
export async function isMuted(db: D1Database, id: string, now = Date.now()): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS muted FROM monitors WHERE id = ? AND muted_until > ?').bind(id, now).first())
}

type Window = { from: number; to: number }

/**
 * The claim an evaluation saves under is still the latest (binds: monitor id, claim). Every write of an evaluation
 * carries it, so one overtaken by an edit or a later run writes nothing: its spec and its groups are out of date.
 */
const HELD = 'EXISTS (SELECT 1 FROM monitor_state WHERE monitor_id = ? AND claim = ?)'

type Held = Pick<Monitor, 'id' | 'threshold' | 'status'>

/**
 * Writes one evaluation: group states (null = forget), the summary, and an event per transition. False: the claim was
 * lost, nothing was written and nothing should be sent.
 */
export async function saveEvaluation(
  db: D1Database,
  m: Held,
  held: number,
  e: { groups: Map<string, GroupState | null>; transitions: Transition[]; state: GroupStateName; value: number | null },
  sent: Set<Transition>,
  w: Window,
  now: number,
): Promise<boolean> {
  const prev = m.status
  const since = prev.state === e.state ? prev.since : now
  const open = [...e.groups.values()].some((g) => g?.open)
  const stmts: D1PreparedStatement[] = [
    db
      .prepare('UPDATE monitor_state SET state = ?, since = ?, last_value = ?, last_eval_at = ?, window_from = ?, window_to = ?, errors = 0, last_error = NULL, alert_since = ? WHERE monitor_id = ? AND claim = ?')
      .bind(e.state, since, e.value, now, w.from, w.to, open ? (prev.alertSince ?? now) : null, m.id, held),
  ]
  for (const [key, g] of e.groups) {
    if (!g) stmts.push(db.prepare(`DELETE FROM monitor_groups WHERE monitor_id = ? AND group_key = ? AND ${HELD}`).bind(m.id, key, m.id, held))
    else
      stmts.push(
        db
          .prepare(
            `INSERT INTO monitor_groups (monitor_id, group_key, state, since, value, open, notified_at, seen_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${HELD}
             ON CONFLICT (monitor_id, group_key) DO UPDATE SET state = excluded.state, since = excluded.since, value = excluded.value, open = excluded.open, notified_at = excluded.notified_at, seen_at = excluded.seen_at`,
          )
          .bind(m.id, key, g.state, g.since, g.value, g.open ? 1 : 0, g.notifiedAt, g.seenAt, m.id, held),
      )
  }
  // leaving error is an event of the monitor's own
  if (prev.state === 'error') stmts.push(eventStmt(db, m, held, null, now, 'error', e.state, e.value, w, null, null))
  for (const t of e.transitions) stmts.push(eventStmt(db, m, held, t.group, now, t.from, t.to, t.value, w, sent.has(t) ? t.notice : null, null))
  const [state] = await db.batch(stmts)
  return state.meta.changes > 0
}

/**
 * A failed evaluation: the monitor reads `error`, its groups keep their states (so nothing flaps or re-alerts).
 * False: the claim was lost, nothing was written.
 */
export async function saveError(db: D1Database, m: Held, held: number, error: string, w: Window, now: number): Promise<boolean> {
  const prev = m.status
  const stmts = [
    db
      .prepare('UPDATE monitor_state SET state = ?, since = ?, last_eval_at = ?, window_from = ?, window_to = ?, errors = errors + 1, last_error = ? WHERE monitor_id = ? AND claim = ?')
      .bind('error', prev.state === 'error' ? prev.since : now, now, w.from, w.to, error.slice(0, 500), m.id, held),
  ]
  if (prev.state !== 'error') stmts.push(eventStmt(db, m, held, null, now, prev.state, 'error', null, w, null, error.slice(0, 500)))
  const [state] = await db.batch(stmts)
  return state.meta.changes > 0
}

const eventStmt = (db: D1Database, m: Held, held: number, group: string | null, at: number, from: string | null, to: string, value: number | null, w: Window, notice: string | null, error: string | null) =>
  db
    .prepare(`INSERT INTO alert_events (monitor_id, group_key, at, from_state, to_state, value, threshold, window_from, window_to, notice, error) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${HELD}`)
    .bind(m.id, group, at, from, to, value, m.threshold, w.from, w.to, notice, error, m.id, held)

/** Events are kept this long. */
export const EVENT_TTL_MS = 90 * 86400_000
export const pruneEvents = (db: D1Database, now: number) => db.prepare('DELETE FROM alert_events WHERE at < ?').bind(now - EVENT_TTL_MS).run()

// --- channels ---

export type ChannelKind = 'email' | 'slack' | 'echo'
export type ChannelConfig = { kind: 'email'; to: string[] } | { kind: 'slack'; url: string } | EchoConfig
export type Channel = { id: string; name: string; config: ChannelConfig; createdAt: number; updatedAt: number }

type ChannelRow = { id: string; name: string; kind: ChannelKind; config_json: string; created_at: number; updated_at: number }
const toChannel = (r: ChannelRow): Channel => ({ id: r.id, name: r.name, config: { kind: r.kind, ...JSON.parse(r.config_json) } as ChannelConfig, createdAt: r.created_at, updatedAt: r.updated_at })
const configJson = ({ kind: _, ...config }: ChannelConfig) => JSON.stringify(config)

/** What sends to a channel: monitors, and projects by their issue alerts. */
export type ChannelUse = { monitors: number; issueProjects: number }

export async function listChannels(db: D1Database): Promise<(Channel & ChannelUse)[]> {
  const { results } = await db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM monitor_channels mc WHERE mc.channel_id = c.id) AS monitors,
         (SELECT COUNT(*) FROM issue_channels ic WHERE ic.channel_id = c.id) AS issue_projects
       FROM channels c ORDER BY c.name COLLATE NOCASE`,
    )
    .all<ChannelRow & { monitors: number; issue_projects: number }>()
  return results.map((r) => ({ ...toChannel(r), monitors: r.monitors, issueProjects: r.issue_projects }))
}

export async function getChannel(db: D1Database, id: string): Promise<Channel | null> {
  const r = await db.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>()
  return r ? toChannel(r) : null
}

/** A monitor's channels. */
export async function monitorChannels(db: D1Database, monitorId: string): Promise<Channel[]> {
  const { results } = await db.prepare('SELECT c.* FROM channels c JOIN monitor_channels mc ON mc.channel_id = c.id WHERE mc.monitor_id = ?').bind(monitorId).all<ChannelRow>()
  return results.map(toChannel)
}

/** Where a project's issue alerts go; none = they are off. */
export async function issueChannels(db: D1Database, projectId: string): Promise<Channel[]> {
  const { results } = await db.prepare('SELECT c.* FROM channels c JOIN issue_channels ic ON ic.channel_id = c.id WHERE ic.project_id = ?').bind(projectId).all<ChannelRow>()
  return results.map(toChannel)
}

export async function createChannel(db: D1Database, name: string, config: ChannelConfig, userId: string, now = Date.now()): Promise<Channel> {
  const id = crypto.randomUUID()
  await db.prepare('INSERT INTO channels (id, name, kind, config_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, name, config.kind, configJson(config), userId, now, now).run()
  return { id, name, config, createdAt: now, updatedAt: now }
}

export async function updateChannel(db: D1Database, id: string, patch: { name: string; config: ChannelConfig }, now = Date.now()): Promise<Channel | null> {
  const res = await db.prepare('UPDATE channels SET name = ?, kind = ?, config_json = ?, updated_at = ? WHERE id = ?').bind(patch.name, patch.config.kind, configJson(patch.config), now, id).run()
  return res.meta.changes ? getChannel(db, id) : null
}

export async function deleteChannel(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM channels WHERE id = ?').bind(id).run()
  return res.meta.changes > 0
}
