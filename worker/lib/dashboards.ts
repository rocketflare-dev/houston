// The dashboards houston ships (builtin rows): inserted when missing, restorable to their shipped config, never deleted.
import { OVERVIEW_BUILTIN, OVERVIEW_DESCRIPTION, OVERVIEW_NAME, overviewConfig } from '../../shared/dashboards/overview'
import { getItem, type ItemInput } from './cube-items'

const BUILTINS: Record<string, () => ItemInput> = {
  [OVERVIEW_BUILTIN]: () => ({ name: OVERVIEW_NAME, description: OVERVIEW_DESCRIPTION, projectId: null, config: overviewConfig() }),
}

/** Inserts each builtin dashboard that has no row yet (cross-project, no owner). Cheap: one read when all exist. */
export async function ensureBuiltinDashboards(db: D1Database, now = Date.now()): Promise<void> {
  const { results } = await db.prepare('SELECT builtin FROM dashboards WHERE builtin IS NOT NULL').all<{ builtin: string }>()
  const have = new Set(results.map((r) => r.builtin))
  for (const [name, make] of Object.entries(BUILTINS)) {
    if (have.has(name)) continue
    const b = make()
    // OR IGNORE: two first requests at once both see it missing; builtin is UNIQUE
    await db
      .prepare('INSERT OR IGNORE INTO dashboards (id, name, description, project_id, config_json, builtin, created_by, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?)')
      .bind(crypto.randomUUID(), b.name, b.description ?? null, JSON.stringify(b.config), name, now, now)
      .run()
  }
}

/** Puts a builtin dashboard back as shipped (name, description, scope and config). null when `id` isn't a builtin row. */
export async function resetBuiltin(db: D1Database, id: string, now = Date.now()) {
  const row = await db.prepare('SELECT builtin FROM dashboards WHERE id = ?').bind(id).first<{ builtin: string | null }>()
  const make = row?.builtin ? BUILTINS[row.builtin] : undefined
  if (!make) return null
  const b = make()
  await db
    .prepare('UPDATE dashboards SET name = ?, description = ?, project_id = NULL, config_json = ?, updated_at = ? WHERE id = ?')
    .bind(b.name, b.description ?? null, JSON.stringify(b.config), now, id)
    .run()
  return getItem(db, 'dashboards', id)
}

/** A builtin dashboard by its name ('overview'), inserted first if missing; null for a name houston doesn't ship. */
export async function getBuiltin(db: D1Database, name: string) {
  if (!Object.hasOwn(BUILTINS, name)) return null
  await ensureBuiltinDashboards(db)
  const row = await db.prepare('SELECT id FROM dashboards WHERE builtin = ?').bind(name).first<{ id: string }>()
  return row ? getItem(db, 'dashboards', row.id) : null
}

export const isBuiltin = async (db: D1Database, id: string) =>
  !!(await db.prepare('SELECT 1 AS x FROM dashboards WHERE id = ? AND builtin IS NOT NULL').bind(id).first())
