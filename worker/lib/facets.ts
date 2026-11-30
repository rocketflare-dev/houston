// Facet lookups: the top values of a field over a recent window, for the Explorer's suggestions and Ask's hints. Owns
// the D1 cache (facet_cache, FACET_TTL_MS per project, signal, field and window), the compile, the Basin run and
// merging concurrent misses for the same key within the isolate. Throws BasinError; callers pick their error policy.
import type { Signal } from '../../shared/query/ast'
import type { FacetValue } from '../../shared/query/responses'
import type { BasinRunner } from './basin'
import { compileFacet, type Ctx } from './query/compile'

export type { FacetValue }

export const FACET_TTL_MS = 5 * 60_000

export type FacetDeps = {
  db: D1Database
  /** `basinRunner`: books every query in query_stats. */
  basin: BasinRunner
  ctx: Ctx
  /** Takes the cache write. */
  waitUntil(p: Promise<unknown>): void
}

export type Facet = { values: FacetValue[]; computedAt: number; cached: boolean }

/** Lookups running in this isolate, by cache key: a second miss for the same key waits for the first. */
const inFlight = new Map<string, Promise<Facet>>()

/** The top values of `field` (canonical, e.g. `http_route`) over the last `window` (`1h`, ≤ 7d). */
export const topValues = (d: FacetDeps, signal: Signal, field: string, window: string): Promise<Facet> =>
  cachedValues(d, signal, field, window, async () => {
    const { sql } = compileFacet({ signal, timeRange: { last: window }, filters: [] }, field, d.ctx)
    return (await d.basin(sql, { kind: 'facet', projectId: d.ctx.projectId })).rows.map((x) => ({ value: x.value, count: Number(x.count) }))
  })

/**
 * Any value list kept in facet_cache under (signal, key, window): the cached one when fresh, else `fresh()` (stored
 * after, in waitUntil). A failed `fresh()` throws and stores nothing. Ask's attribute-key sample uses it with a key no
 * field can have.
 */
export function cachedValues(d: FacetDeps, signal: string, key: string, window: string, fresh: () => Promise<FacetValue[]>): Promise<Facet> {
  const id = JSON.stringify([d.ctx.projectId, signal, key, window])
  const running = inFlight.get(id)
  if (running) return running
  const p = (async (): Promise<Facet> => {
    const hit = await read(d.db, d.ctx.projectId, signal, key, window, d.ctx.now).catch((e) => void console.error('facet_cache read', e))
    if (hit) return { ...hit, cached: true }
    const values = await fresh()
    d.waitUntil(store(d.db, d.ctx.projectId, signal, key, window, values, d.ctx.now).catch((e) => console.error('facet_cache', e)))
    return { values, computedAt: d.ctx.now, cached: false }
  })().finally(() => inFlight.delete(id))
  inFlight.set(id, p)
  return p
}

async function read(db: D1Database, projectId: string, signal: string, field: string, window: string, now: number) {
  const r = await db
    .prepare('SELECT values_json, computed_at FROM facet_cache WHERE project_id = ? AND signal = ? AND field = ? AND window = ? AND computed_at > ?')
    .bind(projectId, signal, field, window, now - FACET_TTL_MS)
    .first<{ values_json: string; computed_at: number }>()
  return r ? { values: JSON.parse(r.values_json) as FacetValue[], computedAt: r.computed_at } : null
}

async function store(db: D1Database, projectId: string, signal: string, field: string, window: string, values: FacetValue[], now: number) {
  await db
    .prepare(
      `INSERT INTO facet_cache (project_id, signal, field, window, values_json, computed_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, signal, field, window) DO UPDATE SET values_json = excluded.values_json, computed_at = excluded.computed_at`,
    )
    .bind(projectId, signal, field, window, JSON.stringify(values), now)
    .run()
}
