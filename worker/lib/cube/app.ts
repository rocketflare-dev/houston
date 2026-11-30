// drizzle-cube on Basin, per request: the security context (projects, window, user), a semantic layer whose queries
// run through basinQuery (recorded in query_stats as 'cube'), and the cube Hono app the routes in worker/cube.ts
// forward to. Results are cached in Workers KV (CACHE; in memory without it), keyed by the projects and window.
import { createCubeApp } from 'drizzle-cube/adapters/hono'
import { MemoryCacheProvider, SemanticLayerCompiler, type AgentConfig, type CacheProvider } from 'drizzle-cube/server'
import { basinConfig, basinQuery, BasinError, recordQuery } from '../basin'
import { getProject, listProjectRefs } from '../projects'
import { basinDrizzle, type BasinRun } from './basin-drizzle'
import { cubes } from './cubes'
import { KvCacheProvider } from './kv-cache'
import { tables } from './tables'
import { snappedStepMs } from '../../../shared/query/range'
import { requestWindow, withWindowRange, type Window } from './window'
import type { CubeContext } from './scope'

/** Where the routes are mounted; the cube app's basePath, so forwarded paths line up. */
export const CUBE_BASE = '/api/cube'
export const PROJECT_HEADER = 'X-Houston-Project'
/** The window for queries that state none (a dashboard's time range): `last=24h` or `from=<ms>&to=<ms>`. */
export const RANGE_HEADER = 'X-Houston-Range'
/** Dev only: the notebook model for this request (scripts/notebook-bench.ts). */
export const MODEL_HEADER = 'X-Houston-Model'

/** The URL's search, with the range header's `last` / `from` / `to` when the URL has none of its own. */
export function windowSearch(search: URLSearchParams, header: string | undefined): URLSearchParams {
  if (!header || ['last', 'from', 'to'].some((k) => search.has(k))) return search
  const out = new URLSearchParams(search)
  for (const [k, v] of new URLSearchParams(header)) if (k === 'last' || k === 'from' || k === 'to') out.set(k, v)
  return out
}
export const CACHE_KEY_PREFIX = 'cube:v1:'

/**
 * How long a result for this (snapped) window is cached: its snapping step (snappedStepMs: ≤ 1 h → 1 min, ≤ 24 h → 5 min, longer
 * → 1 h), so a relative range is recomputed once per step. CUBE_CACHE_TTL_S, when set to a positive number, overrides
 * it for every window. KV's minimum expiry is 60 s; a shorter entry is dropped on read.
 */
export function cacheTtlMs(env: Pick<Env, 'CUBE_CACHE_TTL_S'>, w: Window): number {
  const n = Number(env.CUBE_CACHE_TTL_S || NaN)
  return Number.isFinite(n) && n > 0 ? n * 1000 : snappedStepMs(w)
}

// the fallback when there is no CACHE binding. Created on first use: a provider made at module scope would start
// timers in the global scope, which Workers refuse
let memory: MemoryCacheProvider | null = null
const memoryProvider = (ttlMs: number) => (memory ??= new MemoryCacheProvider({ defaultTtlMs: ttlMs, maxEntries: 500, cleanupIntervalMs: 0 }))
/** Tests: forget the in-memory fallback's results. */
export const clearCubeCache = () => void (memory = null)

/** Workers KV when the CACHE binding is there, else per-isolate memory. */
export function cacheProvider(env: Pick<Env, 'CACHE'>, ttlMs: number): CacheProvider {
  return env.CACHE ? new KvCacheProvider(env.CACHE, ttlMs) : memoryProvider(ttlMs)
}

/** The part of the security context a cached result depends on: the projects and the window (not the user). */
export const cacheKeyContext = (c: CubeContext) => JSON.stringify({ p: c.projects, w: c.window })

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
  // a chat carries a message, not a query: its window is the range header's (or the URL's, else 24 h)
  if (path.endsWith('/meta') || path.endsWith('/agent/chat')) return []
  const v = body === undefined ? parse(search.get('query')) : parse(body)
  if (!v || typeof v !== 'object') return []
  const o = v as { query?: unknown; queries?: unknown }
  if (path.endsWith('/batch')) return Array.isArray(o.queries) ? o.queries : []
  return [o.query ?? o]
}

/**
 * A load or batch request with the window as each query's range where it states none (withWindowRange), so time
 * series come back gap-filled; other paths and unparsable bodies unchanged.
 */
export function withWindowRanges(path: string, search: URLSearchParams, body: string | undefined, w: Window): { search: URLSearchParams; body: string | undefined } {
  const fill = (s: string) => {
    try {
      const v = JSON.parse(s) as { query?: unknown; queries?: unknown }
      if (!v || typeof v !== 'object') return s
      if (path.endsWith('/batch')) return Array.isArray(v.queries) ? JSON.stringify({ ...v, queries: v.queries.map((q) => withWindowRange(q, w)) }) : s
      return JSON.stringify('query' in v ? { ...v, query: withWindowRange(v.query, w) } : withWindowRange(v, w))
    } catch {
      return s
    }
  }
  if (!path.endsWith('/load') && !path.endsWith('/batch')) return { search, body }
  if (body !== undefined) return { search, body: fill(body) }
  const q = search.get('query')
  if (!q) return { search, body }
  const out = new URLSearchParams(search)
  out.set('query', fill(q))
  return { search: out, body }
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
 * with the message, and the route rethrows it so onError maps it like every other Basin error. `agent` turns on
 * `POST /agent/chat` (the notebook agent, worker/lib/cube/agent.ts); its tools query under the same `ctx`.
 */
export function cubeApp(env: Env, ctx: CubeContext, waitUntil: (p: Promise<unknown>) => void, agent?: AgentConfig) {
  let failure: BasinError | null = null
  // a cross-project request is booked as NULL: every project
  const projectId = ctx.scope === 'project' ? ctx.projectIds[0] : null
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
  const ttlMs = cacheTtlMs(env, ctx.window)
  const semanticLayer = semanticLayerFor(env.BASIN_NAMESPACE || 'houston', run, { provider: cacheProvider(env, ttlMs), ttlMs })
  const app = createCubeApp({ semanticLayer, extractSecurityContext: () => ctx, basePath: CUBE_BASE, mcp: { enabled: false }, ...(agent && { agent }) })
  return { app, failure: () => failure }
}

/**
 * The compiler with houston's cubes, executing through `run`; results cached in `cache` when given (the bounds tests
 * run without). Only a miss reaches `run`, so query_stats counts real Basin calls only.
 */
export function semanticLayerFor(ns: string, run: BasinRun, cache?: { provider: CacheProvider; ttlMs: number }) {
  const schema = tables(ns)
  const semanticLayer = new SemanticLayerCompiler({
    drizzle: basinDrizzle(run, schema),
    schema,
    // Basin SQL is close enough to the Postgres dialect (DataFusion); basin-drizzle.ts bridges the rest
    engineType: 'postgres',
    // Basin has no LATERAL: flow queries fall back to the window strategy
    databaseCapabilities: { supportsLateralJoins: false, supportsLateralSubqueriesInCTE: false },
    cache: cache && {
      provider: cache.provider,
      defaultTtlMs: cache.ttlMs,
      keyPrefix: CACHE_KEY_PREFIX,
      includeSecurityContext: true,
      securityContextSerializer: (c) => cacheKeyContext(c as unknown as CubeContext),
      onError: (e, op) => console.error('cube cache', op, e.message),
    },
  })
  for (const cube of cubes(ns)) semanticLayer.registerCube(cube)
  return semanticLayer
}
