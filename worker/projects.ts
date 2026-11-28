import { Hono } from 'hono'
import { requireAdmin, type AppEnv } from './auth'
import { createKey, listKeys, revokeKey } from './lib/api-keys'
import { createProject, getProject, listProjectRefs, listProjects, renameProject } from './lib/projects'
import { isSlug, slugify } from '../shared/slug'

/** GET /api/projects: id, name and slug for every signed-in user (the project switcher). Nothing else. */
export const projectRefs = new Hono<AppEnv>()

projectRefs.get('/', async (c) => c.json({ projects: await listProjectRefs(c.env.DB) }))

/** /api/admin/projects: settings and keys, admins only (404 for everyone else, via the admin router). */
export const projectAdmin = new Hono<AppEnv>()

projectAdmin.use('*', requireAdmin)

const cleanName = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 80 ? v.trim() : null)

projectAdmin.get('/', async (c) => c.json({ projects: await listProjects(c.env.DB) }))

// body { name, slug? }
projectAdmin.post('/', async (c) => {
  const body = await c.req.json<{ name?: unknown; slug?: unknown }>().catch(() => ({}) as { name?: unknown; slug?: unknown })
  const name = cleanName(body.name)
  if (!name) return c.json({ error: 'invalid_name' }, 400)
  const slug = body.slug === undefined || body.slug === '' ? slugify(name) : body.slug
  if (!isSlug(slug)) return c.json({ error: 'invalid_slug' }, 400)
  const p = await createProject(c.env.DB, name, slug)
  if (!p) return c.json({ error: 'slug_taken' }, 409)
  return c.json({ project: p }, 201)
})

// :ref is the id or the slug
projectAdmin.get('/:ref', async (c) => {
  const p = await getProject(c.env.DB, c.req.param('ref'))
  if (!p) return c.json({ error: 'not_found' }, 404)
  return c.json({ project: p, keys: await listKeys(c.env.DB, p.id) })
})

projectAdmin.patch('/:ref', async (c) => {
  const p = await getProject(c.env.DB, c.req.param('ref'))
  if (!p) return c.json({ error: 'not_found' }, 404)
  const name = cleanName((await c.req.json<{ name?: unknown }>().catch(() => ({}) as { name?: unknown })).name)
  if (!name) return c.json({ error: 'invalid_name' }, 400)
  return c.json({ project: await renameProject(c.env.DB, p.id, name) })
})

// body { name }: the raw key is in this response and nowhere else
projectAdmin.post('/:ref/keys', async (c) => {
  const p = await getProject(c.env.DB, c.req.param('ref'))
  if (!p) return c.json({ error: 'not_found' }, 404)
  const name = cleanName((await c.req.json<{ name?: unknown }>().catch(() => ({}) as { name?: unknown })).name)
  if (!name) return c.json({ error: 'invalid_name' }, 400)
  return c.json({ key: await createKey(c.env.DB, p.id, name) }, 201)
})

projectAdmin.delete('/:ref/keys/:keyId', async (c) => {
  const p = await getProject(c.env.DB, c.req.param('ref'))
  if (!p) return c.json({ error: 'not_found' }, 404)
  if (!(await revokeKey(c.env.DB, p.id, c.req.param('keyId')))) return c.json({ error: 'not_found' }, 404)
  return c.json({ ok: true })
})
