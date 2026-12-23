// Keeps issues from growing for ever, once an hour from the cron: hourly counts go after 30 days, issues (with what
// hangs off them) and versions 90 days after they were last seen. Every statement and every run is bounded; what a run
// leaves, the next one takes. The arithmetic (does it keep up?) is in CLAUDE.md.
import { HOUR_MS } from '../../../shared/issues/api'
import { MAX_AGE_MS } from './held'

const DAY = 24 * HOUR_MS
/** Hourly counts are kept as long as ingest accepts occurrences and the API can ask for them. */
export const BUCKET_TTL_MS = MAX_AGE_MS
export const ISSUE_TTL_MS = 90 * DAY
export const VERSION_TTL_MS = 90 * DAY

/** Counts deleted per statement, and statements per run: 20 projects' worth of the most an hour can expire. */
export const BUCKET_BATCH = 5_000
export const BUCKET_MAX_BATCHES = 20
/** Each issue takes at most 120 rows with it (100 versions, 20 samples), so statements are smaller. */
export const ISSUE_BATCH = 50
export const ISSUE_MAX_BATCHES = 10
/** Versions looked at per statement (up to one issue's more), and statements per run. */
export const VERSION_BATCH = 5_000
export const VERSION_MAX_BATCHES = 4
/** app_state: the issue id the next run's look through the versions starts after. */
export const VERSION_CURSOR = 'issue_versions_pruned_to'

const BUCKETS = 'DELETE FROM issue_buckets WHERE (issue_id, hour) IN (SELECT issue_id, hour FROM issue_buckets WHERE hour <= ? ORDER BY hour LIMIT ?)'

// issues_project_status_seen, once per project and status (CROSS JOIN: in that order). An issue that still has counts
// waits until they are pruned, so that what it takes with it stays bounded
const ISSUES = `DELETE FROM issues WHERE rowid IN (
  SELECT i.rowid FROM projects p CROSS JOIN issues i
  WHERE i.project_id = p.id AND i.status IN ('open', 'resolved', 'ignored') AND i.last_seen < ?
    AND NOT EXISTS (SELECT 1 FROM issue_buckets b WHERE b.issue_id = i.id)
  LIMIT ?) RETURNING id`

const VERSIONS_TO = 'SELECT issue_id FROM issue_versions WHERE issue_id > ? ORDER BY issue_id LIMIT 1 OFFSET ?'
// a resolved issue keeps its versions: they are what tells an old release still failing from a regression
const VERSIONS = `DELETE FROM issue_versions WHERE issue_id > ?1 AND issue_id <= ?2 AND last_seen < ?3
  AND (SELECT status FROM issues WHERE id = issue_id) <> 'resolved'`

/** Runs `del` until it finds less than a batch, at most `max` times. Returns what was deleted. */
async function drain(del: () => Promise<number>, batch: number, max: number): Promise<number> {
  let deleted = 0
  for (let i = 0; i < max; i++) {
    const n = await del()
    deleted += n
    if (n < batch) break
  }
  return deleted
}

export async function pruneIssues(db: D1Database, now = Date.now()): Promise<{ buckets: number; issues: number; versions: number }> {
  // an hour goes when all of it is over the age
  const oldBuckets = db.prepare(BUCKETS).bind(now - BUCKET_TTL_MS - HOUR_MS, BUCKET_BATCH)
  const buckets = await drain(async () => (await oldBuckets.run()).meta.changes ?? 0, BUCKET_BATCH, BUCKET_MAX_BATCHES)
  // counted by what it returns: D1's `changes` has the rows that went with an issue in it
  const deadIssues = db.prepare(ISSUES).bind(now - ISSUE_TTL_MS, ISSUE_BATCH)
  const issues = await drain(async () => (await deadIssues.all()).results.length, ISSUE_BATCH, ISSUE_MAX_BATCHES)
  return { buckets, issues, versions: await pruneVersions(db, now - VERSION_TTL_MS) }
}

/**
 * An index on issue_versions.last_seen would cost ingest a row or two per flush, so the table is walked by its key
 * instead: a slice per run, on from where the last one stopped, back to the start after the end.
 */
async function pruneVersions(db: D1Database, before: number): Promise<number> {
  const start = (await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(VERSION_CURSOR).first<{ value: string }>())?.value ?? ''
  let from = start
  let deleted = 0
  for (let i = 0; i < VERSION_MAX_BATCHES; i++) {
    const to = (await db.prepare(VERSIONS_TO).bind(from, VERSION_BATCH - 1).first<{ issue_id: string }>())?.issue_id
    // ids are hex: all of them sort before 'g'
    deleted += (await db.prepare(VERSIONS).bind(from, to ?? 'g', before).run()).meta.changes ?? 0
    from = to ?? ''
    if (!to) break
  }
  if (from !== start) await db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(VERSION_CURSOR, from).run()
  return deleted
}
