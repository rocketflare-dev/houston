// MAGIC_LINKS_ENABLED: the routes, /api/auth/config and admin invites, with links on and off and Google on and off.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browser, signedIn, testEnv, type TestEnv } from './test-app'

const GOOGLE = { GOOGLE_CLIENT_ID: 'client.apps.example', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_ALLOWED_DOMAINS: 'example.com' }

let logged: string[]
function setup(vars: Partial<Env>): TestEnv {
  logged = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  return testEnv(vars)
}
afterEach(() => vi.restoreAllMocks())

const config = async (t: TestEnv) => (await browser(t)('/auth/config')).json()

describe('magic links on (the default)', () => {
  it('reports both methods and keeps the routes', async () => {
    const t = setup({ ...GOOGLE })
    expect(await config(t)).toMatchObject({ google: true, magicLinks: true })
    expect((await browser(t)('/auth/magic-link', { body: { email: 'a@example.com' } })).status).toBe(200)
  })

  it('treats anything but "false" as on', async () => {
    const t = setup({ MAGIC_LINKS_ENABLED: 'yes' })
    expect(await config(t)).toMatchObject({ magicLinks: true })
  })

  it('invites with a sign-in link', async () => {
    const t = setup({})
    const admin = await signedIn(t, 'a1', 'root@example.com', true)
    const res = await admin('/admin/users', { body: { email: 'new@example.com' } })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ created: true, sent: true })
    expect(logged.some((l) => l.includes('new@example.com') && l.includes('/auth/verify?token='))).toBe(true)
  })
})

describe('magic links off', () => {
  it('404s the request and verify routes', async () => {
    const t = setup({ MAGIC_LINKS_ENABLED: 'false', ...GOOGLE })
    const b = browser(t)
    expect((await b('/auth/magic-link', { body: { email: 'root@example.com' } })).status).toBe(404)
    expect((await b('/auth/magic-link/verify', { body: { token: 'x' } })).status).toBe(404)
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM magic_links').get()).toEqual({ n: 0 })
  })

  it('reports magicLinks false', async () => {
    const t = setup({ MAGIC_LINKS_ENABLED: 'FALSE', ...GOOGLE })
    expect(await config(t)).toMatchObject({ google: true, magicLinks: false })
  })

  it('invites without a link, pointing at the sign-in page, when Google is on', async () => {
    const t = setup({ MAGIC_LINKS_ENABLED: 'false', ...GOOGLE })
    const admin = await signedIn(t, 'a1', 'root@example.com', true)
    const res = await admin('/admin/users', { body: { email: 'new@example.com' } })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ created: true, sent: true, user: { email: 'new@example.com' } })
    const line = logged.find((l) => l.includes('new@example.com'))
    expect(line).toContain('http://localhost:5299/login')
    expect(line).not.toContain('token=')
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM magic_links').get()).toEqual({ n: 0 })
  })

  it('refuses an invite when no sign-in method is on, and creates nobody', async () => {
    const t = setup({ MAGIC_LINKS_ENABLED: 'false' })
    const admin = await signedIn(t, 'a1', 'root@example.com', true)
    const res = await admin('/admin/users', { body: { email: 'new@example.com' } })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'no_sign_in_method' })
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'new@example.com'").get()).toEqual({ n: 0 })
  })

  it('reports and warns when no sign-in method is on', async () => {
    const t = setup({ MAGIC_LINKS_ENABLED: 'false' })
    expect(await config(t)).toMatchObject({ google: false, magicLinks: false, warning: 'no_sign_in_method' })
  })
})
