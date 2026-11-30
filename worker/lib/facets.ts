// Facet values cached in D1 per project, signal, field and window.
export const FACET_TTL_MS = 5 * 60_000

import type { FacetValue } from '../../shared/query/responses'

export type { FacetValue }

export async function cachedFacet(db: D1Database, projectId: string, signal: string, field: string, window: string, now = Date.now()) {
  const r = await db
    .prepare('SELECT values_json, computed_at FROM facet_cache WHERE project_id = ? AND signal = ? AND field = ? AND window = ? AND computed_at > ?')
    .bind(projectId, signal, field, window, now - FACET_TTL_MS)
    .first<{ values_json: string; computed_at: number }>()
  return r ? { values: JSON.parse(r.values_json) as FacetValue[], computedAt: r.computed_at } : null
}

export async function storeFacet(db: D1Database, projectId: string, signal: string, field: string, window: string, values: FacetValue[], now = Date.now()) {
  await db
    .prepare(
      `INSERT INTO facet_cache (project_id, signal, field, window, values_json, computed_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, signal, field, window) DO UPDATE SET values_json = excluded.values_json, computed_at = excluded.computed_at`,
    )
    .bind(projectId, signal, field, window, JSON.stringify(values), now)
    .run()
}
