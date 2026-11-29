// drizzle-cube on Basin, per request: the security context (projects, window, user), a semantic layer whose queries
// run through basinQuery (recorded in query_stats as 'cube'), and the cube Hono app the routes in worker/cube.ts
// forward to. The result cache is in memory, per isolate, keyed by the projects and window (not the user).
import { createCubeApp } from 'drizzle-cube/adapters/hono'
import { MemoryCacheProvider, SemanticLayerCompiler } from 'drizzle-cube/server'
import { basinConfig, basinQuery, BasinError, recordQuery } from '../basin'
import { getProject, listProjectRefs } from '../projects'
import { basinDrizzle, type BasinRun } from './basin-drizzle'
import { cubes } from './cubes'
import { tables } from './tables'
import { requestWindow } from './window'
import type { CubeContext } from './scope'

/** Where the routes are mounted; the cube app's basePath, so forwarded paths line up. */
export const CUBE_BASE = '/api/cube'
export const PROJECT_HEADER = 'X-Houston-Project'
const CACHE_TTL_MS = 60_000

// created on first use: a provider made at module scope would start timers in the global scope, which Workers refuse
let cache: MemoryCacheProvider | null = null
const cacheProvider = () => (cache ??= new MemoryCacheProvider({ defaultTtlMs: CACHE_TTL_MS, maxEntries: 500, cleanupIntervalMs: 0 }))
/** Tests: forget cached results. */
export const clearCubeCache = () => void (cache = null)

/** The queries a cube request carries (for its window): `?query=` on GET, `{query}` / a bare query / `{queries}` on POST. */
export function requestQueries(path: string, search: URLSearchParams, body: string | undefined): unknown[] {
  const parse = (s: string | null | undefined): unknown => {
    if (!s) return null
    try {
      return JSON.parse(s)
    } catch {
      return null
    }
  }
  if (path.endsWith('/meta')) return []
  const v = body === undefined ? parse(search.get('query')) : parse(body)
  if (!v || typeof v !== 'object') return []
  const o = v as { query?: unknown; queries?: unknown }
  if (path.endsWith('/batch')) return Array.isArray(o.queries) ? o.queries : []
  return [o.query ?? o]
}

export type ContextError = { error: 'project_not_found'; status: 404 }

/** One project from the header (id or slug), else every project; the window from the request's queries. */
export async function cubeContext(
  db: D1Database,
  r: { project: string | undefined; search: URLSearchParams; queries: unknown[]; userId: string },
  now = Date.now(),
): Promise<CubeContext | ContextError> {
  const window = requestWindow(r.queries, r.search, now)
  if (r.project) {
    const p = await getProject(db, r.project)
    if (!p) return { error: 'project_not_found', status: 404 }
    const one = { id: p.id, slug: p.slug, name: p.name }
    return { projects: [one], projectIds: [p.id], scope: 'project', window, now, userId: r.userId }
  }
  const all = await listProjectRefs(db)
  return { projects: all, projectIds: all.map((p) => p.id), scope: 'cross', window, now, userId: r.userId }
}

/**
 * The cube app for one request. `failure()` is the BasinError a query hit, if any: drizzle-cube answers it as a 500
 * with the message, and the route rethrows it so onError maps it like every other Basin error.
 */
export function cubeApp(env: Env, ctx: CubeContext, waitUntil: (p: Promise<unknown>) => void) {
  let failure: BasinError | null = null
  // cross-project queries are booked to the first project: query_stats.project_id can't be null
  const projectId = ctx.projectIds[0]
  const record = (s: { ms: number; bytesScanned: number; filesScanned: number; rows: number; error: string | null }) =>
    waitUntil(recordQuery(env.DB, { projectId, kind: 'cube', ...s }).catch((e) => console.error('query_stats', e)))
  const run: BasinRun = async (sql) => {
    // no projects: nothing to read, and no Basin call
    if (!ctx.projectIds.length) return { rows: [], columns: [] }
    try {
      const r = await basinQuery(basinConfig(env), sql)
      record({ ms: r.ms, bytesScanned: r.bytesScanned, filesScanned: r.filesScanned, rows: r.rows.length, error: null })
      return r
    } catch (e) {
      if (e instanceof BasinError) {
        failure = e
        if (e.kind !== 'not_configured') record({ ms: e.ms, bytesScanned: 0, filesScanned: 0, rows: 0, error: e.kind })
      }
      throw e
    }
  }
  const semanticLayer = semanticLayerFor(env.BASIN_NAMESPACE || 'houston', run)
  const app = createCubeApp({ semanticLayer, extractSecurityContext: () => ctx, basePath: CUBE_BASE, mcp: { enabled: false } })
  return { app, failure: () => failure }
}

/** The compiler with houston's cubes, executing through `run`. Also used by the bounds tests (`cache: false`). */
export function semanticLayerFor(ns: string, run: BasinRun, opts: { cache?: boolean } = {}) {
  const schema = tables(ns)
  const semanticLayer = new SemanticLayerCompiler({
    drizzle: basinDrizzle(run, schema),
    schema,
    // Basin SQL is close enough to the Postgres dialect (DataFusion); basin-drizzle.ts bridges the rest
    engineType: 'postgres',
    // Basin has no LATERAL: flow queries fall back to the window strategy
    databaseCapabilities: { supportsLateralJoins: false, supportsLateralSubqueriesInCTE: false },
    cache: opts.cache === false ? undefined : {
      provider: cacheProvider(),
      defaultTtlMs: CACHE_TTL_MS,
      keyPrefix: `cube:${ns}:`,
      securityContextSerializer: (c) => JSON.stringify({ p: (c as unknown as CubeContext).projects, w: (c as unknown as CubeContext).window }),
      onError: (e, op) => console.error('cube cache', op, e.message),
    },
  })
  for (const cube of cubes(ns)) semanticLayer.registerCube(cube)
  return semanticLayer
}
