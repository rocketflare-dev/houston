// Dashboards and notebooks API (session or CLI token). Any signed-in user may list, open, edit and delete any item;
// created_by only splits the lists into Mine and Others. Scope is `projectId` in the body (id or slug; null =
// cross-project); `?project=` and `?scope=` on the list are filters only. Builtin dashboards: reset, never deleted.
import { Hono, type Context } from 'hono'
import type { DashboardConfig } from 'drizzle-cube/client'
import type { AppEnv } from './auth'
import { groupByOwner } from '../shared/cube-items'
import { ownTimeless } from '../shared/dashboards/normalize'
import { newDashboardConfig } from '../shared/dashboards/overview'
import { getProject } from './lib/projects'
import { createItem, deleteItem, getItem, listItems, updateItem, type ItemPatch, type ItemTable } from './lib/cube-items'
import { ensureBuiltinDashboards, getBuiltin, isBuiltin, resetBuiltin } from './lib/dashboards'

const MAX_NAME = 200
const MAX_DESCRIPTION = 2000
/** D1 rows hold up to 1 MB; a config past this is a mistake, not a dashboard. */
const MAX_CONFIG_BYTES = 512 * 1024

type Body = { name?: unknown; description?: unknown; projectId?: unknown; config?: unknown }
type Parsed = { ok: true; patch: ItemPatch } | { ok: false; res: Response }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** The shape drizzle-cube needs to open the item: a dashboard's portlets, a notebook's blocks and messages. */
const configOk = (t: ItemTable, v: unknown) =>
  isObject(v) && (t === 'dashboards' ? Array.isArray(v.portlets) : Array.isArray(v.blocks ?? []) && Array.isArray(v.messages ?? []))

async function parse(c: Context<AppEnv>, t: ItemTable, b: Body, create: boolean): Promise<Parsed> {
  const bad = (error: string) => ({ ok: false as const, res: c.json({ error }, 400) })
  const patch: ItemPatch = {}
  if (b.name !== undefined || create) {
    const name = typeof b.name === 'string' ? b.name.trim() : ''
    if (!name || name.length > MAX_NAME) return bad('invalid_name')
    patch.name = name
  }
  if (b.description !== undefined) {
    if (b.description !== null && (typeof b.description !== 'string' || b.description.length > MAX_DESCRIPTION)) return bad('invalid_description')
    patch.description = typeof b.description === 'string' ? b.description.trim() || null : null
  }
  if (b.projectId !== undefined) {
    if (b.projectId === null) patch.projectId = null
    else if (typeof b.projectId !== 'string' || !b.projectId) return bad('project_not_found')
    else {
      const p = await getProject(c.env.DB, b.projectId)
      if (!p) return bad('project_not_found')
      patch.projectId = p.id
    }
  } else if (create) patch.projectId = null
  if (b.config !== undefined) {
    if (!configOk(t, b.config) || JSON.stringify(b.config).length > MAX_CONFIG_BYTES) return bad('invalid_config')
    // the top bar owns a dashboard's time: drop the ranges a saved config states (the notebook agent writes some)
    patch.config = t === 'dashboards' ? ownTimeless(b.config as DashboardConfig) : b.config
  } else if (create) patch.config = t === 'dashboards' ? newDashboardConfig() : { blocks: [], messages: [] }
  return { ok: true, patch }
}

const body = (c: Context) => c.req.json<Body>().catch(() => ({}) as Body)
const notFound = (c: Context) => c.json({ error: 'not_found' }, 404)
const KEY = { dashboards: 'dashboard', notebooks: 'notebook' } as const

function itemRoutes(t: ItemTable) {
  const r = new Hono<AppEnv>()
  const one = KEY[t]

  // ?scope=project|cross|all &project=<id|slug> &owner=me|others|all → { mine, others }, newest first
  r.get('/', async (c) => {
    const scope = c.req.query('scope') ?? 'all'
    const owner = c.req.query('owner') ?? 'all'
    if (!['project', 'cross', 'all'].includes(scope)) return c.json({ error: 'invalid_scope' }, 400)
    if (!['me', 'others', 'all'].includes(owner)) return c.json({ error: 'invalid_owner' }, 400)
    const ref = c.req.query('project')
    let projectId: string | undefined
    if (ref) {
      const p = await getProject(c.env.DB, ref)
      if (!p) return c.json({ error: 'project_not_found' }, 404)
      projectId = p.id
    }
    if (t === 'dashboards') await ensureBuiltinDashboards(c.env.DB)
    const rows = await listItems(c.env.DB, t, { scope: scope as 'all', projectId })
    return c.json(groupByOwner(rows, c.get('user').id, owner as 'all'))
  })

  // a dashboard also by its builtin name: /api/dashboards/overview
  r.get('/:id', async (c) => {
    const id = c.req.param('id')
    const item = (await getItem(c.env.DB, t, id)) ?? (t === 'dashboards' ? await getBuiltin(c.env.DB, id) : null)
    if (!item) return notFound(c)
    // a dashboard saved before ranges were dropped on write opens without them too
    if (t === 'dashboards' && isObject(item.config) && Array.isArray(item.config.portlets)) item.config = ownTimeless(item.config as unknown as DashboardConfig)
    return c.json({ [one]: item })
  })

  r.post('/', async (c) => {
    const p = await parse(c, t, await body(c), true)
    if (!p.ok) return p.res
    const { name, description, projectId, config } = p.patch
    const item = await createItem(c.env.DB, t, { name: name!, description, projectId: projectId ?? null, config }, c.get('user').id)
    return c.json({ [one]: item }, 201)
  })

  r.patch('/:id', async (c) => {
    const p = await parse(c, t, await body(c), false)
    if (!p.ok) return p.res
    const item = await updateItem(c.env.DB, t, c.req.param('id'), p.patch)
    return item ? c.json({ [one]: item }) : notFound(c)
  })

  r.delete('/:id', async (c) => {
    const id = c.req.param('id')
    if (t === 'dashboards' && (await isBuiltin(c.env.DB, id))) return c.json({ error: 'builtin', message: 'Houston’s own dashboards can be reset, not deleted.' }, 409)
    return (await deleteItem(c.env.DB, t, id)) ? c.json({ ok: true }) : notFound(c)
  })

  return r
}

export const dashboards = itemRoutes('dashboards')
export const notebooks = itemRoutes('notebooks')

// a builtin dashboard back to its shipped config; 409 on a user dashboard
// (by id, or by the builtin's name: /api/dashboards/overview/reset)
dashboards.post('/:id/reset', async (c) => {
  const id = (await getBuiltin(c.env.DB, c.req.param('id')))?.id ?? c.req.param('id')
  const item = await resetBuiltin(c.env.DB, id)
  if (item) return c.json({ dashboard: item })
  return (await getItem(c.env.DB, 'dashboards', id)) ? c.json({ error: 'not_builtin' }, 409) : notFound(c)
})
