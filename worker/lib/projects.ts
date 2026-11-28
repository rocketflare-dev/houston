import type { Project, ProjectRef } from '../../shared/types'

type Row = { id: string; name: string; slug: string; created_at: number }
const toProject = (r: Row): Project => ({ id: r.id, name: r.name, slug: r.slug, createdAt: r.created_at })

export async function listProjects(db: D1Database): Promise<Project[]> {
  const { results } = await db.prepare('SELECT id, name, slug, created_at FROM projects ORDER BY name').all<Row>()
  return results.map(toProject)
}

/** id, name and slug only: for every signed-in user. */
export async function listProjectRefs(db: D1Database): Promise<ProjectRef[]> {
  const { results } = await db.prepare('SELECT id, name, slug FROM projects ORDER BY name').all<ProjectRef>()
  return results
}

/** By id or slug. */
export async function getProject(db: D1Database, ref: string): Promise<Project | null> {
  const r = await db.prepare('SELECT id, name, slug, created_at FROM projects WHERE id = ?1 OR slug = ?1').bind(ref).first<Row>()
  return r ? toProject(r) : null
}

/** null when the slug is taken. */
export async function createProject(db: D1Database, name: string, slug: string, now = Date.now()): Promise<Project | null> {
  const p: Project = { id: crypto.randomUUID(), name, slug, createdAt: now }
  const res = await db.prepare('INSERT OR IGNORE INTO projects (id, name, slug, created_at) VALUES (?, ?, ?, ?)').bind(p.id, name, slug, now).run()
  return res.meta.changes ? p : null
}

export async function renameProject(db: D1Database, id: string, name: string): Promise<Project | null> {
  await db.prepare('UPDATE projects SET name = ? WHERE id = ?').bind(name, id).run()
  return getProject(db, id)
}
