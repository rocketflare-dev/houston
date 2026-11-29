// D1 access shared by dashboards and notebooks (same columns; dashboards add `builtin`). Rows join users and projects
// so each carries its owner and scope. Every signed-in user may read and write any row; created_by only splits lists.
import type { CubeItem, CubeItemSummary, ItemScope } from '../../shared/cube-items'

export type ItemTable = 'dashboards' | 'notebooks'

type Row = {
  id: string
  name: string
  description: string | null
  project_id: string | null
  project_slug: string | null
  project_name: string | null
  builtin: string | null
  created_by: string | null
  owner_email: string | null
  created_at: number
  updated_at: number
  config_json?: string
}

const builtinCol = (t: ItemTable) => (t === 'dashboards' ? 'i.builtin' : 'NULL')
const select = (t: ItemTable, config: boolean) =>
  `SELECT i.id, i.name, i.description, i.project_id, p.slug AS project_slug, p.name AS project_name, ${builtinCol(t)} AS builtin,
     i.created_by, u.email AS owner_email, i.created_at, i.updated_at${config ? ', i.config_json' : ''}
   FROM ${t} i LEFT JOIN projects p ON p.id = i.project_id LEFT JOIN users u ON u.id = i.created_by`

const toSummary = (r: Row): CubeItemSummary => ({
  id: r.id,
  name: r.name,
  description: r.description,
  project: r.project_id ? { id: r.project_id, slug: r.project_slug ?? '', name: r.project_name ?? '' } : null,
  builtin: r.builtin,
  createdBy: r.created_by ? { id: r.created_by, email: r.owner_email ?? '' } : null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

/** `scope`: project (any project, or `projectId` only), cross, or all; `projectId` with scope all also keeps cross rows. */
export type ListFilter = { scope?: ItemScope | 'all'; projectId?: string }

export async function listItems(db: D1Database, t: ItemTable, f: ListFilter = {}): Promise<CubeItemSummary[]> {
  const where: string[] = []
  const args: unknown[] = []
  const scope = f.scope ?? 'all'
  if (scope === 'cross') where.push('i.project_id IS NULL')
  else if (scope === 'project') {
    if (f.projectId) where.push('i.project_id = ?'), args.push(f.projectId)
    else where.push('i.project_id IS NOT NULL')
  } else if (f.projectId) where.push('(i.project_id = ? OR i.project_id IS NULL)'), args.push(f.projectId)
  const sql = `${select(t, false)}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY i.updated_at DESC`
  const { results } = await db.prepare(sql).bind(...args).all<Row>()
  return results.map(toSummary)
}

export async function getItem<C = unknown>(db: D1Database, t: ItemTable, id: string): Promise<CubeItem<C> | null> {
  const r = await db.prepare(`${select(t, true)} WHERE i.id = ?`).bind(id).first<Row>()
  return r ? { ...toSummary(r), config: JSON.parse(r.config_json ?? '{}') as C } : null
}

export type ItemInput = { name: string; description?: string | null; projectId: string | null; config: unknown }

export async function createItem(db: D1Database, t: ItemTable, input: ItemInput, userId: string | null, now = Date.now(), builtin: string | null = null): Promise<CubeItem> {
  const id = crypto.randomUUID()
  const cols = t === 'dashboards' ? ', builtin' : ''
  const marks = t === 'dashboards' ? ', ?' : ''
  const args: unknown[] = [id, input.name, input.description ?? null, input.projectId, JSON.stringify(input.config), userId, now, now]
  if (t === 'dashboards') args.push(builtin)
  await db.prepare(`INSERT INTO ${t} (id, name, description, project_id, config_json, created_by, created_at, updated_at${cols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?${marks})`).bind(...args).run()
  return (await getItem(db, t, id))!
}

/** undefined keeps a field; `projectId` null makes the item cross-project. null when there's no such item. */
export type ItemPatch = { name?: string; description?: string | null; projectId?: string | null; config?: unknown }

export async function updateItem(db: D1Database, t: ItemTable, id: string, p: ItemPatch, now = Date.now()): Promise<CubeItem | null> {
  const sets: string[] = []
  const args: unknown[] = []
  if (p.name !== undefined) sets.push('name = ?'), args.push(p.name)
  if (p.description !== undefined) sets.push('description = ?'), args.push(p.description)
  if (p.projectId !== undefined) sets.push('project_id = ?'), args.push(p.projectId)
  if (p.config !== undefined) sets.push('config_json = ?'), args.push(JSON.stringify(p.config))
  sets.push('updated_at = ?')
  args.push(now, id)
  const res = await db.prepare(`UPDATE ${t} SET ${sets.join(', ')} WHERE id = ?`).bind(...args).run()
  return res.meta.changes ? getItem(db, t, id) : null
}

export async function deleteItem(db: D1Database, t: ItemTable, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM ${t} WHERE id = ?`).bind(id).run()
  return res.meta.changes > 0
}
