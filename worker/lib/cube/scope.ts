// The bounds on every cube query, the same three compile.ts puts on its own (shared/signals.ts scopeBounds, so the two
// can't drift): the request's projects, the ts window and the __ingest_ts margin. Each cube's `sql()` returns this as
// its WHERE.
import { sql, type SQL } from 'drizzle-orm'
import { scopeBounds } from '../../../shared/signals'
import { str, ts } from '../query/compile'
import type { Window } from './window'
import type { SignalTable } from './tables'

export type CubeProject = { id: string; slug: string; name: string }

/** What extractSecurityContext gives every cube: one project (X-Houston-Project) or all of them. */
export type CubeContext = {
  projects: CubeProject[]
  projectIds: string[]
  scope: 'project' | 'cross'
  window: Window
  now: number
  userId: string
}

/** `project_id IN (…) AND ts >= from AND ts < to AND __ingest_ts >= from − 10 min [AND __ingest_ts < to + 60 min]`. */
export function scopedWhere(t: SignalTable, ctx: CubeContext): SQL {
  const col = { project_id: t.projectId, ts: t.ts, __ingest_ts: t.ingestTs }
  // literals through compile.ts's quoting; no projects matches nothing (and the request never reaches Basin)
  const w = scopeBounds(ctx.projectIds, ctx.window, ctx.now).map((b) =>
    b.column === 'project_id'
      ? sql`${col[b.column]} IN (${sql.raw(b.value.length ? b.value.map(str).join(', ') : 'NULL')})`
      : sql`${col[b.column]} ${sql.raw(b.op === 'gte' ? '>=' : '<')} ${sql.raw(ts(b.value))}`,
  )
  return sql.join(w, sql.raw(' AND '))
}

/** `CASE project_id WHEN '<id>' THEN '<slug|name>' … END` over the context's projects: the project dimensions. */
export function projectCase(t: SignalTable, ctx: CubeContext, field: 'slug' | 'name'): SQL {
  if (!ctx.projects.length) return sql`CAST(NULL AS VARCHAR)`
  const whens = ctx.projects.map((p) => sql.raw(`WHEN ${str(p.id)} THEN ${str(p[field])}`))
  return sql`CASE ${t.projectId} ${sql.join(whens, sql.raw(' '))} END`
}
