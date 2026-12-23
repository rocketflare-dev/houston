import type { Signal } from '../../shared/otlp/schema'
import type { OverviewReceived } from '../../shared/overview'

export type IngestCounts = { accepted: number; rejected: number; failed: number; bytes: number; sentBytes: number }

const DAY = 24 * 60 * 60 * 1000
export const utcDay = (now: number) => now - (now % DAY)

/** Adds one request's counts to today's row for the project and signal (a single upsert). */
export async function recordIngest(db: D1Database, projectId: string, signal: Signal, n: IngestCounts, now = Date.now()) {
  await db
    .prepare(
      `INSERT INTO ingest_stats (project_id, day, signal, requests, accepted, rejected, failed, bytes, sent_bytes)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, day, signal) DO UPDATE SET
         requests = requests + 1,
         accepted = accepted + excluded.accepted,
         rejected = rejected + excluded.rejected,
         failed = failed + excluded.failed,
         bytes = bytes + excluded.bytes,
         sent_bytes = sent_bytes + excluded.sent_bytes`,
    )
    .bind(projectId, utcDay(now), signal, n.accepted, n.rejected, n.failed, n.bytes, n.sentBytes)
    .run()
}

/** What each project received on `now`'s UTC day, over its signals; one that received nothing has no entry. */
export async function receivedOn(db: D1Database, now: number): Promise<Map<string, OverviewReceived>> {
  // the projects first: the primary key starts with them, and `day` has no index of its own
  const { results } = await db
    .prepare(
      `SELECT p.id, SUM(s.accepted) AS accepted, SUM(s.rejected) AS rejected, SUM(s.failed) AS failed
       FROM projects p CROSS JOIN ingest_stats s ON s.project_id = p.id AND s.day = ? GROUP BY p.id`,
    )
    .bind(utcDay(now))
    .all<OverviewReceived & { id: string }>()
  return new Map(results.map(({ id, ...n }) => [id, n]))
}
