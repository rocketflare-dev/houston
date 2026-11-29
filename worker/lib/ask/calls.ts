// The per-user rate limit and the call log (ask_calls), for Ask and for notebook questions (`kind`, counted apart). A
// call's row is written before the model runs, so concurrent requests count against the limit too.
/** Questions per user per minute, unless ASK_RATE_PER_MIN says otherwise. */
export const ASK_PER_MINUTE = 20
export const askRate = (v: string | undefined): number => {
  const n = Number(v)
  return v && Number.isInteger(n) && n > 0 ? n : ASK_PER_MINUTE
}
const WINDOW_MS = 60_000
const KEEP_MS = 30 * 86400_000

export type CallOutcome = 'ok' | 'repaired' | 'failed' | 'refused' | 'error'
/** ask: POST /api/query/ask; notebook: POST /api/cube/agent/chat (projectId null = cross-project). */
export type CallKind = 'ask' | 'notebook'

/** Starts a call, or says how long to wait (s) when the user has had `limit` of this kind in the last minute. */
export async function startCall(
  db: D1Database,
  s: { userId: string; projectId: string | null; model: string; limit?: number; kind?: CallKind },
  now = Date.now(),
): Promise<{ id: number } | { retryAfter: number }> {
  const limit = s.limit ?? ASK_PER_MINUTE
  const kind = s.kind ?? 'ask'
  const recent = await db
    .prepare('SELECT at FROM ask_calls WHERE user_id = ? AND kind = ? AND at > ? ORDER BY at ASC')
    .bind(s.userId, kind, now - WINDOW_MS)
    .all<{ at: number }>()
  const rows = recent.results ?? []
  if (rows.length >= limit) {
    // the slot frees when the oldest call that keeps it full leaves the window
    const oldest = rows[rows.length - limit].at
    return { retryAfter: Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000)) }
  }
  const r = await db.prepare('INSERT INTO ask_calls (user_id, project_id, kind, at, model) VALUES (?, ?, ?, ?, ?) RETURNING id').bind(s.userId, s.projectId, kind, now, s.model).first<{ id: number }>()
  return { id: r!.id }
}

/** `turns`: the model calls a notebook question took (Ask leaves it out). */
export async function finishCall(db: D1Database, id: number, r: { outcome: CallOutcome; ms: number; error?: string | null; turns?: number }, now = Date.now()) {
  await db.batch([
    db.prepare('UPDATE ask_calls SET outcome = ?, ms = ?, error = ?, turns = ? WHERE id = ?').bind(r.outcome, r.ms, r.error ?? null, r.turns ?? null, id),
    db.prepare('DELETE FROM ask_calls WHERE at < ?').bind(now - KEEP_MS),
  ])
}
