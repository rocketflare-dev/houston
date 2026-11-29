// The dev-only Admin login: on in local dev, absent (404) anywhere else.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from '../index'
import { addUser, browser, testEnv } from './test-app'

afterEach(() => vi.restoreAllMocks())

type Me = { user: { id: string; email: string; isAdmin: boolean } | null }
const me = async (b: ReturnType<typeof browser>) => ((await (await b('/auth/me')).json()) as Me).user
const config = async (t: ReturnType<typeof testEnv>) => (await (await browser(t)('/auth/config')).json()) as { devLogin?: boolean }

describe('dev login', () => {
  it('signs in as ADMIN_EMAIL, an admin, with a working session', async () => {
    const t = testEnv()
    const b = browser(t)
    const res = await b('/auth/dev-login', { body: { returnTo: '/traces' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, returnTo: '/traces' })
    expect(b.jar.get('hs_session')).toBeTruthy()
    expect(await me(b)).toMatchObject({ email: 'root@example.com', isAdmin: true })
  })

  it('keeps returnTo same-origin', async () => {
    const res = await browser(testEnv())('/auth/dev-login', { body: { returnTo: '//evil.example' } })
    expect(await res.json()).toMatchObject({ returnTo: '/' })
  })

  it('uses the first admin when ADMIN_EMAIL is unset', async () => {
    const t = testEnv({ ADMIN_EMAIL: '' })
    addUser(t, 'u1', 'member@example.com')
    addUser(t, 'a1', 'boss@example.com', true)
    const b = browser(t)
    await b('/auth/dev-login', { body: {} })
    expect(await me(b)).toMatchObject({ id: 'a1', isAdmin: true })
  })

  it('creates the admin when there are no users', async () => {
    const t = testEnv({ ADMIN_EMAIL: '' })
    const b = browser(t)
    expect((await b('/auth/dev-login', { body: {} })).status).toBe(200)
    expect(await me(b)).toMatchObject({ email: 'admin@example.com', isAdmin: true })
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 })
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM app_state WHERE key = 'admin_bootstrapped_at'").get()).toEqual({ n: 1 })
  })

  it('404s in production, like an unknown route, and signs nobody in', async () => {
    const t = testEnv({ APP_URL: 'https://houston.example.com' })
    const origin = 'https://houston.example.com'
    const res = await app.request(`${origin}/api/auth/dev-login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' }, t.env)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
    expect(res.headers.getSetCookie()).toEqual([])
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 })
  })

  it('refuses a cross-origin post', async () => {
    const t = testEnv()
    const res = await app.request('http://localhost:5299/api/auth/dev-login', { method: 'POST', headers: { origin: 'https://evil.example' } }, t.env)
    expect(res.status).toBe(403)
  })

  it('shows devLogin in the sign-in config only in dev', async () => {
    expect((await config(testEnv())).devLogin).toBe(true)
    expect((await config(testEnv({ APP_URL: 'https://houston.example.com' }))).devLogin).toBeUndefined()
  })
})
