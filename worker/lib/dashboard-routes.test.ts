// Dashboards and notebooks routes end to end on the real migrations: CRUD, scope, Mine / Others, the builtin overview.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browser, signedIn, testEnv, type TestEnv } from './test-app'
import { OVERVIEW_BUILTIN } from '../../shared/dashboards/overview'
import type { CubeItem, CubeItemSummary, OwnedLists } from '../../shared/cube-items'
import { agentDashboard, RELATIVE } from '../../shared/dashboards/agent-dashboard.fixture'
import { stated } from './cube/window'

let t: TestEnv
let a: Awaited<ReturnType<typeof signedIn>>
let b: Awaited<ReturnType<typeof signedIn>>

type Lists = OwnedLists<CubeItemSummary>
const config = { portlets: [], layoutMode: 'rows' }
const ids = (l: CubeItemSummary[]) => l.map((i) => i.id)
const json = async <T,>(res: Response) => (await res.json()) as T

async function create(who: typeof a, path: string, body: Record<string, unknown>) {
  const res = await who(path, { body })
  expect(res.status).toBe(201)
  const j = await json<Record<string, CubeItem>>(res)
  return Object.values(j)[0]
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
  a = await signedIn(t, 'u1', 'a@example.com')
  b = await signedIn(t, 'u2', 'b@example.com')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe.each(['/dashboards', '/notebooks'])('%s access', (path) => {
  it('needs a session', async () => {
    const anon = browser(t)
    expect((await anon(path)).status).toBe(401)
    expect((await anon(path, { body: { name: 'x' } })).status).toBe(401)
  })

  it('refuses a cookie write from a foreign origin', async () => {
    expect((await a(path, { body: { name: 'x' }, headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })

  it('404s an unknown ?project= on the list', async () => {
    const res = await a(`${path}?project=nope`)
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'project_not_found' })
  })

  it('400s an unknown project in the body', async () => {
    const res = await a(path, { body: { name: 'x', projectId: 'nope' } })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'project_not_found' })
  })

  it('needs a name and a config of the right shape', async () => {
    expect(await json(await a(path, { body: {} }))).toMatchObject({ error: 'invalid_name' })
    expect(await json(await a(path, { body: { name: 'x', config: [] } }))).toMatchObject({ error: 'invalid_config' })
  })
})

describe.each(['/dashboards', '/notebooks'])('%s CRUD', (path) => {
  it('creates cross-project by default, and in a project by id or slug', async () => {
    const cross = await create(a, path, { name: 'All' })
    expect(cross.project).toBeNull()
    expect(cross.createdBy).toEqual({ id: 'u1', email: 'a@example.com' })
    expect(cross.config).toBeTruthy()
    expect((await create(a, path, { name: 'Mine', projectId: 'one' })).project).toEqual({ id: 'p1', slug: 'one', name: 'One' })
    expect((await create(a, path, { name: 'Mine', projectId: 'p2' })).project?.id).toBe('p2')
  })

  it('reads, updates (scope too) and deletes, for any signed-in user', async () => {
    const i = await create(a, path, { name: 'Old', projectId: 'one', config: path === '/dashboards' ? config : { blocks: [], messages: [] } })
    expect((await b(`${path}/${i.id}`)).status).toBe(200)
    const res = await b(`${path}/${i.id}`, { method: 'PATCH', body: { name: 'New', projectId: null } })
    expect(res.status).toBe(200)
    const got = Object.values(await json<Record<string, CubeItem>>(res))[0]
    expect(got).toMatchObject({ name: 'New', project: null, createdBy: { id: 'u1' } })
    expect((await b(`${path}/${i.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await a(`${path}/${i.id}`)).status).toBe(404)
    expect((await a(`${path}/${i.id}`, { method: 'PATCH', body: { name: 'x' } })).status).toBe(404)
  })

  it('splits the list into Mine and Others, newest first', async () => {
    const x = await create(a, path, { name: 'x' })
    const y = await create(b, path, { name: 'y' })
    const z = await create(a, path, { name: 'z' })
    t.sqlite.prepare(`UPDATE ${path.slice(1)} SET updated_at = CASE id WHEN ? THEN 1 WHEN ? THEN 3 ELSE 2 END`).run(x.id, z.id)
    const l = await json<Lists>(await a(path))
    expect(ids(l.mine)).toEqual([z.id, x.id])
    expect(ids(l.others).filter((id) => id === y.id)).toEqual([y.id])
    expect(l.others.find((i) => i.id === y.id)?.createdBy?.email).toBe('b@example.com')
    expect((await json<Lists>(await a(`${path}?owner=me`))).others).toEqual([])
    expect((await json<Lists>(await a(`${path}?owner=others`))).mine).toEqual([])
  })

  it('filters by scope and project', async () => {
    const c = await create(a, path, { name: 'c' })
    const p1 = await create(a, path, { name: 'p1', projectId: 'one' })
    const p2 = await create(a, path, { name: 'p2', projectId: 'two' })
    const mine = async (q: string) => ids((await json<Lists>(await a(`${path}${q}`))).mine).sort()
    expect(await mine('?scope=cross')).toEqual([c.id])
    expect(await mine('?scope=project')).toEqual([p1.id, p2.id].sort())
    expect(await mine('?scope=project&project=one')).toEqual([p1.id])
    expect(await mine('?project=two')).toEqual([c.id, p2.id].sort())
    expect((await a(`${path}?scope=bogus`)).status).toBe(400)
  })

  it('goes when its project is deleted, and loses its owner when the user is', async () => {
    const p = await create(a, path, { name: 'p', projectId: 'one' })
    const c = await create(b, path, { name: 'c' })
    t.sqlite.prepare("DELETE FROM projects WHERE id = 'p1'").run()
    t.sqlite.prepare("DELETE FROM users WHERE id = 'u2'").run()
    expect((await a(`${path}/${p.id}`)).status).toBe(404)
    const got = Object.values(await json<Record<string, CubeItem>>(await a(`${path}/${c.id}`)))[0]
    expect(got.createdBy).toBeNull()
  })
})

describe('the builtin overview', () => {
  const overview = async () => (await json<Lists>(await a('/dashboards'))).others.find((i) => i.builtin === OVERVIEW_BUILTIN)!

  it('is created on the first list, once, cross-project and owned by nobody', async () => {
    const o = await overview()
    expect(o).toMatchObject({ project: null, createdBy: null, builtin: OVERVIEW_BUILTIN })
    await a('/dashboards')
    await b('/dashboards')
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM dashboards WHERE builtin IS NOT NULL').get()).toEqual({ n: 1 })
    expect((await json<Lists>(await b('/dashboards'))).others[0].id).toBe(o.id)
  })

  it('is left out of project-only lists', async () => {
    await a('/dashboards')
    expect((await json<Lists>(await a('/dashboards?scope=project'))).others).toEqual([])
  })

  it('can be edited, then reset to its shipped config', async () => {
    const o = await overview()
    const shipped = (await json<{ dashboard: CubeItem<typeof config> }>(await a(`/dashboards/${o.id}`))).dashboard
    await a(`/dashboards/${o.id}`, { method: 'PATCH', body: { name: 'Mine now', projectId: 'one', config } })
    const res = await b(`/dashboards/${o.id}/reset`, { body: {} })
    expect(res.status).toBe(200)
    const back = (await json<{ dashboard: CubeItem }>(res)).dashboard
    expect(back).toMatchObject({ name: shipped.name, project: null, builtin: OVERVIEW_BUILTIN })
    expect(back.config).toEqual(shipped.config)
  })

  it('cannot be deleted (409 builtin)', async () => {
    const o = await overview()
    const res = await a(`/dashboards/${o.id}`, { method: 'DELETE' })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'builtin' })
  })

  it('reset refuses user dashboards (409) and unknown ids (404)', async () => {
    const d = await create(a, '/dashboards', { name: 'd' })
    expect((await a(`/dashboards/${d.id}/reset`, { body: {} })).status).toBe(409)
    expect((await a('/dashboards/nope/reset', { body: {} })).status).toBe(404)
  })

  it('opens by its builtin name too', async () => {
    const res = await a('/dashboards/overview')
    expect(res.status).toBe(200)
    const d = (await json<{ dashboard: CubeItem }>(res)).dashboard
    expect(d.builtin).toBe(OVERVIEW_BUILTIN)
    expect((await a('/dashboards/nonesuch')).status).toBe(404)
    expect((await a('/dashboards/overview/reset', { body: {} })).status).toBe(200)
  })

  it('comes back after the row is removed', async () => {
    const o = await overview()
    t.sqlite.prepare('DELETE FROM dashboards WHERE id = ?').run(o.id)
    expect((await overview()).id).not.toBe(o.id)
  })
})

describe('time is the top bar’s', () => {
  type Dash = { portlets: { analysisConfig: { query: object } }[]; filters: { id: string }[] }
  const ranges = (c: Dash) => c.portlets.flatMap((p) => stated(p.analysisConfig.query, Date.now()))

  it('a dashboard saved from a notebook keeps no time range of its own', async () => {
    const d = await create(a, '/dashboards', { name: 'From a notebook', config: agentDashboard(RELATIVE) })
    expect(ranges(d.config as Dash)).toEqual([])
    expect((d.config as Dash).filters.map((f) => f.id)).toEqual(['service', 'route'])
  })

  it('an update drops them too', async () => {
    const d = await create(a, '/dashboards', { name: 'x' })
    const res = await json<{ dashboard: CubeItem<Dash> }>(await a(`/dashboards/${d.id}`, { method: 'PATCH', body: { config: agentDashboard() } }))
    expect(ranges(res.dashboard.config)).toEqual([])
  })

  it('a dashboard stored with ranges opens without them', async () => {
    const d = await create(a, '/dashboards', { name: 'x' })
    t.sqlite.prepare('UPDATE dashboards SET config_json = ? WHERE id = ?').run(JSON.stringify(agentDashboard()), d.id)
    const res = await json<{ dashboard: CubeItem<Dash> }>(await a(`/dashboards/${d.id}`))
    expect(ranges(res.dashboard.config)).toEqual([])
  })
})
