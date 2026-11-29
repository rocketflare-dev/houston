// The bounds on every cube query, the same three compile.ts puts on its own: the request's projects, the ts window and
// the __ingest_ts margin (INGEST_MARGIN, shared so the two can't drift). Each cube's `sql()` returns this as its WHERE.
import { sql, type SQL } from 'drizzle-orm'
import { INGEST_MARGIN, str, ts } from '../query/compile'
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
  const { from, to } = ctx.window
  // literals through compile.ts's quoting; no projects matches nothing (and the request never reaches Basin)
  const ids = ctx.projectIds.length ? sql.raw(ctx.projectIds.map(str).join(', ')) : sql.raw('NULL')
  const w = [
    sql`${t.projectId} IN (${ids})`,
    sql`${t.ts} >= ${sql.raw(ts(from))}`,
    sql`${t.ts} < ${sql.raw(ts(to))}`,
    sql`${t.ingestTs} >= ${sql.raw(ts(from - INGEST_MARGIN.beforeMs))}`,
  ]
  if (to + INGEST_MARGIN.afterMs < ctx.now) w.push(sql`${t.ingestTs} < ${sql.raw(ts(to + INGEST_MARGIN.afterMs))}`)
  return sql.join(w, sql.raw(' AND '))
}

/** `CASE project_id WHEN '<id>' THEN '<slug|name>' … END` over the context's projects: the project dimensions. */
export function projectCase(t: SignalTable, ctx: CubeContext, field: 'slug' | 'name'): SQL {
  if (!ctx.projects.length) return sql`CAST(NULL AS VARCHAR)`
  const whens = ctx.projects.map((p) => sql.raw(`WHEN ${str(p.id)} THEN ${str(p[field])}`))
  return sql`CASE ${t.projectId} ${sql.join(whens, sql.raw(' '))} END`
}
