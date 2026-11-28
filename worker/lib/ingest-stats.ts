import type { Signal } from '../../shared/otlp/schema'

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
