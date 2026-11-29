import type { Query } from '../../shared/query/ast'

/** `columns`: the results table's columns (`shared/columns.ts`), or null for the viewer's own. */
export type SavedQuery = { id: string; projectId: string; name: string; query: Query; columns: string[] | null; createdBy: string | null; createdAt: number; updatedAt: number }

type Row = { id: string; project_id: string; name: string; query_json: string; columns_json: string | null; created_by: string | null; created_at: number; updated_at: number }
const toSaved = (r: Row): SavedQuery => ({ id: r.id, projectId: r.project_id, name: r.name, query: JSON.parse(r.query_json), columns: r.columns_json ? JSON.parse(r.columns_json) : null, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at })
const COLS = 'id, project_id, name, query_json, columns_json, created_by, created_at, updated_at'

export async function listSaved(db: D1Database, projectId: string): Promise<SavedQuery[]> {
  const { results } = await db.prepare(`SELECT ${COLS} FROM saved_queries WHERE project_id = ? ORDER BY name`).bind(projectId).all<Row>()
  return results.map(toSaved)
}

export const getSaved = async (db: D1Database, projectId: string, id: string) => {
  const r = await db.prepare(`SELECT ${COLS} FROM saved_queries WHERE id = ? AND project_id = ?`).bind(id, projectId).first<Row>()
  return r ? toSaved(r) : null
}

export async function createSaved(db: D1Database, projectId: string, name: string, query: Query, userId: string, now = Date.now(), columns: string[] | null = null): Promise<SavedQuery> {
  const id = crypto.randomUUID()
  await db
    .prepare('INSERT INTO saved_queries (id, project_id, name, query_json, columns_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, projectId, name, JSON.stringify(query), columns ? JSON.stringify(columns) : null, userId, now, now)
    .run()
  return { id, projectId, name, query, columns, createdBy: userId, createdAt: now, updatedAt: now }
}

/** null when there's no such query in the project. `columns`: undefined keeps them, null clears them. */
export async function updateSaved(db: D1Database, projectId: string, id: string, patch: { name?: string; query?: Query; columns?: string[] | null }, now = Date.now()): Promise<SavedQuery | null> {
  const setCols = patch.columns !== undefined ? 1 : 0
  const res = await db
    .prepare('UPDATE saved_queries SET name = COALESCE(?, name), query_json = COALESCE(?, query_json), columns_json = CASE WHEN ? THEN ? ELSE columns_json END, updated_at = ? WHERE id = ? AND project_id = ?')
    .bind(patch.name ?? null, patch.query ? JSON.stringify(patch.query) : null, setCols, patch.columns ? JSON.stringify(patch.columns) : null, now, id, projectId)
    .run()
  return res.meta.changes ? getSaved(db, projectId, id) : null
}

export async function deleteSaved(db: D1Database, projectId: string, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM saved_queries WHERE id = ? AND project_id = ?').bind(id, projectId).run()
  return res.meta.changes > 0
}
