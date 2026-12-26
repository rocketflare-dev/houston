// What the routes over query/insights.ts share: their projects (one, or `?project=*` for every one), window, queries and
// errors.
import type { Context } from 'hono'
import { DB_MAX_RANGE_MS } from '../../shared/db-insights'
import { resolveRange } from '../../shared/query/ast'
import { ALL_PROJECTS } from '../../shared/project-scope'
import { rangeFromSearch } from '../../shared/query/range'
import type { QueryMeta, Row } from '../../shared/query/responses'
import type { ProjectRef } from '../../shared/types'
import { BasinError, basinNamespace, basinRunner, ERROR_STATUS, type QueryKind } from './basin'
import { projectsOf } from './project-scope'
import { CompileError, type ProjectsCtx } from './query/compile'

/** `?last=24h` (the default) or `?from=&to=` (epoch ms), at most 7 days; null when it is anything else. */
function windowOf(url: string, now: number): { from: number; to: number } | null {
  const p = new URL(url).searchParams
  const range = ['last', 'from', 'to'].some((k) => p.has(k)) ? rangeFromSearch(p) : { last: '24h' }
  const w = range && resolveRange(range, now)
  return w && w.to - w.from <= DB_MAX_RANGE_MS ? w : null
}
const badWindow = (c: Context) => c.json({ error: 'invalid_window', message: 'Give last=24h, or from and to in epoch ms: at most 7 days.' }, 400)

export const onError = (area: string) => (e: Error, c: Context) => {
  if (e instanceof BasinError) return c.json({ error: e.kind, message: e.message }, ERROR_STATUS[e.kind])
  if (e instanceof CompileError) return c.json({ error: 'invalid_query', message: e.message }, 400)
  console.error(area, e)
  return c.json({ error: 'internal' }, 500)
}

export type Insights = {
  projects: ProjectRef[]
  window: { from: number; to: number }
  ctx: ProjectsCtx
  /** Runs the queries together; any failure is the route's. A null one isn't run, and has no rows. */
  run<K extends string>(sqls: Record<K, string | null>): Promise<{ rows: Record<K, Row[]>; meta: QueryMeta }>
}

/** What a request is about, or the error to answer. The project ids are D1's, whatever the request says. */
export async function insightsOf(c: Context, kind: QueryKind): Promise<Insights | Response> {
  const projects = await projectsOf(c)
  if (projects instanceof Response) return projects
  const now = Date.now()
  const window = windowOf(c.req.url, now)
  if (!window) return badWindow(c)
  const basin = basinRunner(c.env, (x) => c.executionCtx.waitUntil(x))
  // every project is booked as none, as a cube query is
  const projectId = c.req.query('project') === ALL_PROJECTS ? null : projects[0].id
  return {
    projects,
    window,
    ctx: { projectIds: projects.map((p) => p.id), now, namespace: basinNamespace(c.env) },
    async run<K extends string>(sqls: Record<K, string | null>) {
      const names = Object.keys(sqls) as K[]
      const all = await Promise.all(names.map((k) => (sqls[k] === null ? null : basin(sqls[k], { kind, projectId }))))
      return {
        rows: Object.fromEntries(names.map((k, i) => [k, all[i]?.rows ?? []])) as Record<K, Row[]>,
        meta: { ms: Math.max(0, ...all.map((r) => r?.ms ?? 0)), bytesScanned: all.reduce((n, r) => n + (r?.bytesScanned ?? 0), 0), ...window },
      }
    },
  }
}
