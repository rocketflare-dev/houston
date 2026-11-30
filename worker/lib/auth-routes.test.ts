// The sign-in, session and admin user routes, end to end on the real migrations.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addUser, browser, testEnv, type TestEnv } from './test-app'
import { issueLink } from './magic-links'

let t: TestEnv
let logged: string[]

beforeEach(() => {
  t = testEnv()
  logged = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')))
})
afterEach(() => vi.restoreAllMocks())

const tokenFrom = (line: string | undefined) => line?.match(/token=([\w-]+)/)?.[1]

/** Asks for a link and returns the token that was logged (dev: no Resend key). */
async function requestLink(b: ReturnType<typeof browser>, email: string) {
  const before = logged.length
  const res = await b('/auth/magic-link', { body: { email } })
  return { res, token: tokenFrom(logged.slice(before).find((l) => l.includes('token='))) }
}

async function signIn(email: string) {
  const b = browser(t)
  const { token } = await requestLink(b, email)
  expect(token, `no link for ${email}`).toBeTruthy()
  expect((await b('/auth/magic-link/verify', { body: { token } })).status).toBe(200)
  return b
}

const me = async (b: ReturnType<typeof browser>) => ((await (await b('/auth/me')).json()) as { user: { id: string; email: string; isAdmin: boolean } | null }).user

describe('magic link sign-in', () => {
  it('bootstraps ADMIN_EMAIL and signs it in', async () => {
    const b = await signIn('root@example.com')
    expect(await me(b)).toMatchObject({ email: 'root@example.com', isAdmin: true })
    const s = t.sqlite.prepare('SELECT id FROM sessions').all() as { id: string }[]
    expect(s).toHaveLength(1)
    expect(s[0].id).toMatch(/^[0-9a-f]{64}$/)
  })

  it('gives unknown and known addresses the same reply, and only sends to known ones', async () => {
    addUser(t, 'u1', 'known@example.com')
    const b = browser(t)
    const known = await requestLink(b, 'known@example.com')
    const unknown = await requestLink(b, 'stranger@example.com')
    expect(unknown.res.status).toBe(known.res.status)
    expect(await unknown.res.text()).toBe(await known.res.text())
    expect(known.token).toBeTruthy()
    expect(unknown.token).toBeUndefined()
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'stranger@example.com'").get()).toEqual({ n: 0 })
  })

  it('refuses a used link', async () => {
    addUser(t, 'u1', 'a@example.com')
    const b = browser(t)
    const { token } = await requestLink(b, 'a@example.com')
    expect((await b('/auth/magic-link/verify', { body: { token } })).status).toBe(200)
    const again = await browser(t)('/auth/magic-link/verify', { body: { token } })
    expect(again.status).toBe(400)
  })

  it('rejects invalid addresses', async () => {
    expect((await browser(t)('/auth/magic-link', { body: { email: 'not-an-email' } })).status).toBe(400)
  })

  it('needs a session for the API', async () => {
    expect((await browser(t)('/projects')).status).toBe(401)
    expect(await me(browser(t))).toBeNull()
  })

  it('logs out', async () => {
    const b = await signIn('root@example.com')
    await b('/auth/logout', { body: {} })
    expect(await me(b)).toBeNull()
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
  })

  it('refuses cross-origin writes', async () => {
    const { app } = await import('../index')
    const res = await app.request('http://localhost:5299/api/auth/logout', { method: 'POST', headers: { origin: 'https://evil.example' } }, t.env)
    expect(res.status).toBe(403)
  })
})

describe('the session cookie', () => {
  /** Signs in through a link issued directly (production has no logged links), returning the Set-Cookie. */
  async function setCookieFor(env: TestEnv) {
    const token = await issueLink(env.env.DB, { email: 'root@example.com', adminEmail: 'root@example.com' })
    const res = await browser(env)('/auth/magic-link/verify', { body: { token } })
    expect(res.status).toBe(200)
    return res.headers.getSetCookie()[0]
  }

  it('is __Host-hs_session in production: Secure, Path=/, no Domain, HttpOnly', async () => {
    const c = await setCookieFor(testEnv({ APP_URL: 'https://houston.example.com' }))
    expect(c).toMatch(/^__Host-hs_session=/)
    expect(c).toMatch(/; Secure/)
    expect(c).toMatch(/; Path=\//)
    expect(c).toMatch(/; HttpOnly/)
    expect(c).not.toMatch(/Domain=/i)
  })

  it('is plain hs_session in local dev (http://localhost can’t hold a Secure prefix cookie everywhere)', async () => {
    const c = await setCookieFor(t)
    expect(c).toMatch(/^hs_session=/)
    expect(c).not.toMatch(/; Secure/)
  })

  it('signs in with the production name only in production', async () => {
    const prod = testEnv({ APP_URL: 'https://houston.example.com' })
    const b = browser(prod)
    const token = await issueLink(prod.env.DB, { email: 'root@example.com', adminEmail: 'root@example.com' })
    await b('/auth/magic-link/verify', { body: { token } })
    expect(await me(b)).toMatchObject({ email: 'root@example.com' })
    const value = b.jar.get('__Host-hs_session')!
    expect(await me(browser(prod, `hs_session=${value}`))).toBeNull()
  })
})

describe('admin users', () => {
  it('404s every admin route for non-admins', async () => {
    addUser(t, 'u1', 'a@example.com')
    const b = await signIn('a@example.com')
    for (const [path, method] of [
      ['/admin/users', 'GET'],
      ['/admin/users', 'POST'],
      ['/admin/users/u1/admin', 'POST'],
      ['/admin/users/u1/disable', 'POST'],
      ['/admin/users/u1/enable', 'POST'],
      ['/admin/users/u1', 'DELETE'],
    ])
      expect((await b(path, { method, body: method === 'POST' ? { email: 'x@example.com', admin: true } : undefined })).status, `${method} ${path}`).toBe(404)
    expect(t.sqlite.prepare("SELECT is_admin FROM users WHERE id = 'u1'").get()).toEqual({ is_admin: 0 })
  })

  it('invites a user, who can then sign in', async () => {
    const root = await signIn('root@example.com')
    const before = logged.length
    const res = await root('/admin/users', { body: { email: 'New@Example.com' } })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ user: { email: 'new@example.com', isAdmin: false }, created: true, sent: true })
    const token = tokenFrom(logged.slice(before).find((l) => l.includes('token=')))
    const b = browser(t)
    expect((await b('/auth/magic-link/verify', { body: { token } })).status).toBe(200)
    expect(await me(b)).toMatchObject({ email: 'new@example.com', isAdmin: false })
    const list = (await (await root('/admin/users')).json()) as { users: { email: string }[] }
    expect(list.users.map((u) => u.email).sort()).toEqual(['new@example.com', 'root@example.com'])
  })

  it('disabling a user ends their sessions and stops new links; enabling lets them back', async () => {
    addUser(t, 'u1', 'a@example.com')
    const root = await signIn('root@example.com')
    const a = await signIn('a@example.com')
    expect(await me(a)).toBeTruthy()
    expect((await root('/admin/users/u1/disable', { body: {} })).status).toBe(200)
    expect(await me(a)).toBeNull()
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u1'").get()).toEqual({ n: 0 })
    expect((await requestLink(browser(t), 'a@example.com')).token).toBeUndefined()
    expect((await root('/admin/users/u1/enable', { body: {} })).status).toBe(200)
    expect(await me(await signIn('a@example.com'))).toMatchObject({ id: 'u1' })
  })

  it('never leaves no admin', async () => {
    const root = await signIn('root@example.com')
    const id = (await me(root))!.id
    expect((await root(`/admin/users/${id}/admin`, { body: { admin: false } })).status).toBe(409)
    expect((await root(`/admin/users/${id}/disable`, { body: {} })).status).toBe(409)
    expect((await root(`/admin/users/${id}`, { method: 'DELETE' })).status).toBe(409)
    expect(await me(root)).toMatchObject({ isAdmin: true })

    // a disabled second admin doesn't count
    addUser(t, 'u2', 'b@example.com', true)
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u2'").run()
    expect((await root(`/admin/users/${id}/admin`, { body: { admin: false } })).status).toBe(409)

    // an enabled one does
    t.sqlite.prepare("UPDATE users SET disabled_at = NULL WHERE id = 'u2'").run()
    expect((await root(`/admin/users/${id}/admin`, { body: { admin: false } })).status).toBe(200)
    expect(await me(root)).toMatchObject({ isAdmin: false })
  })

  it('makes admins and deletes users', async () => {
    addUser(t, 'u1', 'a@example.com')
    const root = await signIn('root@example.com')
    const a = await signIn('a@example.com')
    expect(await (await root('/admin/users/u1/admin', { body: { admin: true } })).json()).toMatchObject({ user: { isAdmin: true } })
    expect(await me(a)).toMatchObject({ isAdmin: true })
    expect((await root('/admin/users/u1', { method: 'DELETE' })).status).toBe(200)
    expect(await me(a)).toBeNull()
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u1'").get()).toEqual({ n: 0 })
    expect((await root('/admin/users/nope', { method: 'DELETE' })).status).toBe(404)
  })
})
