import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKey, generateKey, listKeys, projectForKey, revokeKey } from './api-keys'
import { addUser, browser, testEnv, type TestEnv } from './test-app'

let t: TestEnv

beforeEach(() => {
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
})

describe('api keys', () => {
  it('find their project, and nothing else does', async () => {
    const k = await createKey(t.env.DB, 'p1', 'ingest')
    expect(k.key).toMatch(/^hs_[A-Za-z0-9_-]{43}$/)
    expect(k.key.startsWith(k.prefix)).toBe(true)
    expect(await projectForKey(t.env.DB, k.key)).toEqual({ projectId: 'p1', keyId: k.id })
    for (const bad of [null, undefined, '', 'hs_', generateKey(), k.key.slice(0, -1), k.key + 'x', k.key.replace('hs_', 'xx_')])
      expect(await projectForKey(t.env.DB, bad), String(bad)).toBeNull()
  })

  it('are stored as hashes only', async () => {
    const k = await createKey(t.env.DB, 'p1', 'ingest')
    const row = t.sqlite.prepare('SELECT * FROM api_keys').get() as Record<string, unknown>
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.values(row)).not.toContain(k.key)
    const [listed] = await listKeys(t.env.DB, 'p1')
    expect(listed).not.toHaveProperty('key')
    expect(listed).not.toHaveProperty('keyHash')
  })

  it('stop working when revoked, only from their own project', async () => {
    const k = await createKey(t.env.DB, 'p1', 'ingest')
    expect(await revokeKey(t.env.DB, 'p2', k.id)).toBe(false)
    expect(await projectForKey(t.env.DB, k.key)).not.toBeNull()
    expect(await revokeKey(t.env.DB, 'p1', k.id)).toBe(true)
    expect(await revokeKey(t.env.DB, 'p1', k.id)).toBe(false)
    expect(await projectForKey(t.env.DB, k.key)).toBeNull()
    expect((await listKeys(t.env.DB, 'p1'))[0].revokedAt).toBeTypeOf('number')
  })

  it('stamp last use at most once a minute', async () => {
    const k = await createKey(t.env.DB, 'p1', 'ingest')
    const used = () => (t.sqlite.prepare('SELECT last_used_at FROM api_keys').get() as { last_used_at: number }).last_used_at
    await projectForKey(t.env.DB, k.key, 1_000_000)
    expect(used()).toBe(1_000_000)
    await projectForKey(t.env.DB, k.key, 1_030_000)
    expect(used()).toBe(1_000_000)
    await projectForKey(t.env.DB, k.key, 1_061_000)
    expect(used()).toBe(1_061_000)
  })
})

describe('project routes', () => {
  let logged: string[]
  beforeEach(() => {
    logged = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')))
  })
  afterEach(() => vi.restoreAllMocks())

  async function signIn(email: string) {
    const b = browser(t)
    await b('/auth/magic-link', { body: { email } })
    const token = logged.at(-1)?.match(/token=([\w-]+)/)?.[1]
    expect((await b('/auth/magic-link/verify', { body: { token } })).status).toBe(200)
    return b
  }

  it('admins create projects and manage keys', async () => {
    const root = await signIn('root@example.com')
    const res = await root('/admin/projects', { body: { name: 'Web App' } })
    expect(res.status).toBe(201)
    const { project } = (await res.json()) as { project: { id: string; slug: string } }
    expect(project.slug).toBe('web-app')
    expect((await root('/admin/projects', { body: { name: 'Web App' } })).status).toBe(409)
    expect((await root('/admin/projects', { body: { name: 'x', slug: 'Not A Slug' } })).status).toBe(400)
    expect((await root('/admin/projects', { body: { name: '' } })).status).toBe(400)
    expect((await root(`/admin/projects/${project.id}`, { method: 'PATCH', body: { name: 'Web' } })).status).toBe(200)

    const kres = await root(`/admin/projects/${project.slug}/keys`, { body: { name: 'prod' } })
    expect(kres.status).toBe(201)
    const { key } = (await kres.json()) as { key: { id: string; key: string } }
    expect(await projectForKey(t.env.DB, key.key)).toMatchObject({ projectId: project.id })
    const seen = (await (await root(`/admin/projects/${project.slug}`)).json()) as { keys: Record<string, unknown>[] }
    expect(seen.keys).toHaveLength(1)
    expect(seen.keys[0]).not.toHaveProperty('key')

    expect((await root(`/admin/projects/${project.id}/keys/${key.id}`, { method: 'DELETE' })).status).toBe(200)
    expect(await projectForKey(t.env.DB, key.key)).toBeNull()
    expect((await root('/admin/projects/nope')).status).toBe(404)
  })

  it('gives every signed-in user only id, name and slug', async () => {
    addUser(t, 'u1', 'a@example.com')
    const a = await signIn('a@example.com')
    const res = await a('/projects')
    expect(res.status).toBe(200)
    const { projects } = (await res.json()) as { projects: Record<string, unknown>[] }
    expect(projects).toHaveLength(2)
    for (const p of projects) expect(Object.keys(p).sort()).toEqual(['id', 'name', 'slug'])
    expect((await browser(t)('/projects')).status).toBe(401)
  })

  it('404s settings and keys for non-admins, and changes nothing', async () => {
    addUser(t, 'u1', 'a@example.com')
    const k = await createKey(t.env.DB, 'p1', 'ingest')
    const a = await signIn('a@example.com')
    for (const [path, method] of [
      ['/admin/projects', 'GET'],
      ['/admin/projects', 'POST'],
      ['/admin/projects/one', 'GET'],
      ['/admin/projects/p1', 'GET'],
      ['/admin/projects/one', 'PATCH'],
      ['/admin/projects/one/keys', 'POST'],
      [`/admin/projects/one/keys/${k.id}`, 'DELETE'],
      ['/projects/one', 'GET'],
      ['/projects/one/keys', 'POST'],
      ['/projects', 'POST'],
    ])
      expect((await a(path, { method, body: method === 'POST' || method === 'PATCH' ? { name: 'x' } : undefined })).status, `${method} ${path}`).toBe(404)
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 2 })
    expect(t.sqlite.prepare("SELECT name FROM projects WHERE id = 'p1'").get()).toEqual({ name: 'One' })
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM api_keys').get()).toEqual({ n: 1 })
    expect(await projectForKey(t.env.DB, k.key)).not.toBeNull()
  })
})
