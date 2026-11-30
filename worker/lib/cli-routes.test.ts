// houston login (device code), CLI tokens as Bearer auth, and the token list/revoke routes, on the real app.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browser, signedIn, testEnv, type TestEnv } from './test-app'
import { normalizeCode, userCode } from './cli-tokens'
import { sha256Hex } from './auth-utils'

let t: TestEnv
const ORIGIN = { origin: 'http://localhost:5299' }

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type Start = { deviceCode: string; userCode: string; verifyUrl: string; expiresAt: number; interval: number }
const start = async (name = 'laptop') => (await (await browser(t)('/auth/cli/start', { body: { name } })).json()) as Start
const poll = (deviceCode: string) => browser(t)('/auth/cli/poll', { body: { deviceCode } })
const confirm = (b: ReturnType<typeof browser>, code: string, headers: Record<string, string> = ORIGIN) => b('/auth/cli/confirm', { body: { code }, headers })

/** A full login for a signed-in browser user: the raw token. */
async function login(b: ReturnType<typeof browser>) {
  const s = await start()
  expect((await confirm(b, s.userCode)).status).toBe(200)
  const r = (await (await poll(s.deviceCode)).json()) as { token: string; tokenId: string }
  return r
}
const as = (token: string) => (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  browser(t)(path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } })

describe('user codes', () => {
  it('are two groups of four from the consonant alphabet, and normalise from what people type', () => {
    expect(userCode()).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/)
    expect(normalizeCode('bcdf ghjk')).toBe('BCDF-GHJK')
    expect(normalizeCode('BCDFGHJK')).toBe('BCDF-GHJK')
    expect(normalizeCode('ABCD-EFGH')).toBeNull()
    expect(normalizeCode('BCD')).toBeNull()
  })
})

describe('the login flow', () => {
  it('starts with a device code, a user code and the confirm URL (without the code); the device code is stored hashed', async () => {
    const s = await start('my-host')
    expect(s.deviceCode).toMatch(/^[\w-]{43}$/)
    expect(s.verifyUrl).toBe('http://localhost:5299/cli')
    expect(s.expiresAt - Date.now()).toBeGreaterThan(9 * 60_000)
    expect(s.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000)
    const row = t.sqlite.prepare('SELECT device_hash, name FROM cli_logins').get() as { device_hash: string; name: string }
    expect(row).toEqual({ device_hash: await sha256Hex(s.deviceCode), name: 'my-host' })
  })

  it('polls pending until confirmed, then hands out a token once', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com', true)
    const s = await start()
    expect(await (await poll(s.deviceCode)).json()).toEqual({ status: 'pending' })
    const pending = await b(`/auth/cli/pending?code=${s.userCode.toLowerCase()}`)
    expect(await pending.json()).toMatchObject({ login: { userCode: s.userCode, name: 'laptop' } })
    expect((await confirm(b, s.userCode)).status).toBe(200)
    const r = await poll(s.deviceCode)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { status: string; token: string; user: unknown }
    expect(body).toMatchObject({ status: 'ok', user: { id: 'u1', email: 'a@example.com', isAdmin: true } })
    expect(body.token).toMatch(/^hsc_[\w-]{43}$/)
    const stored = t.sqlite.prepare('SELECT token_hash, prefix, name FROM cli_tokens').get() as { token_hash: string; prefix: string; name: string }
    expect(stored).toEqual({ token_hash: await sha256Hex(body.token), prefix: body.token.slice(0, 12), name: 'laptop' })
    // single use: the next poll and a second confirm are refused
    const again = await poll(s.deviceCode)
    expect(again.status).toBe(400)
    expect(await again.json()).toEqual({ error: 'used' })
    expect(await (await confirm(b, s.userCode)).json()).toEqual({ error: 'used' })
  })

  it('says how long ago the login was started, by the server clock', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const s = await start()
    t.sqlite.prepare('UPDATE cli_logins SET created_at = ?').run(Date.now() - 42_000)
    const r = (await (await b(`/auth/cli/pending?code=${s.userCode}`)).json()) as { login: { ageS: number } }
    expect(r.login.ageS).toBeGreaterThanOrEqual(42)
    expect(r.login.ageS).toBeLessThan(45)
  })

  it('refuses a wrong or unknown code, and an unknown device code', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    await start()
    expect(await (await confirm(b, 'BCDF-GHJK')).json()).toEqual({ error: 'invalid' })
    expect(await (await confirm(b, 'not a code')).json()).toEqual({ error: 'invalid' })
    expect(await (await poll('x'.repeat(43))).json()).toEqual({ error: 'invalid' })
    expect(await (await poll('short')).json()).toEqual({ error: 'invalid' })
  })

  it('expires after 10 minutes, for confirm and poll', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const s = await start()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1)
    expect(await (await confirm(b, s.userCode)).json()).toEqual({ error: 'expired' })
    expect(await (await poll(s.deviceCode)).json()).toEqual({ error: 'expired' })
  })

  it('confirming needs a browser session and our Origin', async () => {
    const s = await start()
    expect((await confirm(browser(t), s.userCode)).status).toBe(401)
    const b = await signedIn(t, 'u1', 'a@example.com')
    expect((await confirm(b, s.userCode, {})).status).toBe(403)
    expect((await confirm(b, s.userCode, { origin: 'https://evil.example' })).status).toBe(403)
    // a CLI token can't approve another login
    const { token } = await login(b)
    const other = await start()
    expect((await as(token)('/auth/cli/confirm', { body: { code: other.userCode }, headers: ORIGIN })).status).toBe(401)
    expect((await as(token)(`/auth/cli/pending?code=${other.userCode}`)).status).toBe(401)
    expect(await (await poll(other.deviceCode)).json()).toEqual({ status: 'pending' })
  })

  it('gives nothing to a user disabled between confirm and poll', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const s = await start()
    await confirm(b, s.userCode)
    t.sqlite.prepare('UPDATE users SET disabled_at = 1 WHERE id = ?').run('u1')
    expect((await poll(s.deviceCode)).status).toBe(400)
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM cli_tokens').get()).toEqual({ n: 0 })
  })
})

describe('Bearer CLI tokens', () => {
  it('act as the same user with the same admin rights', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com', true)
    const { token } = await login(b)
    const me = await (await as(token)('/auth/me')).json()
    expect(me).toEqual({ user: { id: 'u1', email: 'a@example.com', isAdmin: true } })
    expect((await as(token)('/admin/users')).status).toBe(200)
    expect((await as(token)('/projects')).status).toBe(200)
  })

  it('a non-admin token gets the admin 404', async () => {
    const b = await signedIn(t, 'u2', 'b@example.com')
    const { token } = await login(b)
    expect((await as(token)('/admin/users')).status).toBe(404)
  })

  it('refuses a malformed, unknown, revoked or expired token, and a disabled user’s', async () => {
    expect((await as('hsc_nope')('/projects')).status).toBe(401)
    expect((await as('hsc_' + 'a'.repeat(43))('/projects')).status).toBe(401)
    const b = await signedIn(t, 'u1', 'a@example.com')
    const one = await login(b)
    expect((await b(`/cli-tokens/${one.tokenId}`, { method: 'DELETE', headers: ORIGIN })).status).toBe(200)
    expect((await as(one.token)('/projects')).status).toBe(401)

    const two = await login(b)
    t.sqlite.prepare('UPDATE cli_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1, two.tokenId)
    expect((await as(two.token)('/projects')).status).toBe(401)

    const three = await login(b)
    expect((await as(three.token)('/projects')).status).toBe(200)
    t.sqlite.prepare('UPDATE users SET disabled_at = 1 WHERE id = ?').run('u1')
    expect((await as(three.token)('/projects')).status).toBe(401)
  })

  it('never falls back to the cookie when the header is there', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    expect((await b('/projects', { headers: { authorization: 'Bearer hsc_bad' } })).status).toBe(401)
    expect((await b('/projects', { headers: { authorization: 'Basic eDp5' } })).status).toBe(401)
  })

  it('slides the expiry on use, at most once a minute', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const { token, tokenId } = await login(b)
    t.sqlite.prepare('UPDATE cli_tokens SET expires_at = ?, last_used_at = ? WHERE id = ?').run(Date.now() + 1000, Date.now() - 120_000, tokenId)
    await as(token)('/projects')
    const r = t.sqlite.prepare('SELECT expires_at FROM cli_tokens WHERE id = ?').get(tokenId) as { expires_at: number }
    expect(r.expires_at - Date.now()).toBeGreaterThan(89 * 86400_000)
  })

  it('are exempt from the cross-origin write check (no cookie is used); cookies are not', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com', true)
    const { token } = await login(b)
    const evil = { origin: 'https://evil.example' }
    expect((await b('/admin/projects', { body: { name: 'X' }, headers: evil })).status).toBe(403)
    expect((await as(token)('/admin/projects', { body: { name: 'Y' }, headers: evil })).status).toBe(201)
  })

  it('opens the tail, which rechecks the token (not a session) on its alarm', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const { token } = await login(b)
    const res = await as(token)('/tail?project=one', { headers: { upgrade: 'websocket', origin: 'https://elsewhere.example' } })
    expect(res.status).toBe(200)
    const [{ req }] = t.tail.upgrades
    expect(req.headers.get('x-tail-session')).toBe('tok:' + (await sha256Hex(token)))
    expect(req.headers.get('authorization')).toBeNull()
  })

  it('logout with a token revokes that token only', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const one = await login(b)
    const two = await login(b)
    expect((await as(one.token)('/auth/logout', { body: {} })).status).toBe(200)
    expect((await as(one.token)('/projects')).status).toBe(401)
    expect((await as(two.token)('/projects')).status).toBe(200)
    expect((await b('/projects')).status).toBe(200)
  })
})

describe('/api/cli-tokens', () => {
  it('lists only your own tokens, marks the current one, and revokes only your own', async () => {
    const a = await signedIn(t, 'u1', 'a@example.com')
    const z = await signedIn(t, 'u2', 'z@example.com')
    const mine = await login(a)
    const theirs = await login(z)
    const list = (await (await as(mine.token)('/cli-tokens')).json()) as { tokens: { id: string; current: boolean; prefix: string }[] }
    expect(list.tokens.map((x) => [x.id, x.current])).toEqual([[mine.tokenId, true]])
    expect(JSON.stringify(list)).not.toContain(mine.token)
    expect((await as(mine.token)(`/cli-tokens/${theirs.tokenId}`, { method: 'DELETE' })).status).toBe(404)
    expect((await as(theirs.token)('/projects')).status).toBe(200)
  })

  it('disabling a user revokes their tokens; deleting removes them', async () => {
    const admin = await signedIn(t, 'a1', 'root@example.com', true)
    const u = await signedIn(t, 'u1', 'a@example.com')
    const { token } = await login(u)
    expect((await admin('/admin/users/u1/disable', { body: {}, headers: ORIGIN })).status).toBe(200)
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM cli_tokens WHERE user_id = ? AND revoked_at IS NULL').get('u1')).toEqual({ n: 0 })
    await admin('/admin/users/u1/enable', { body: {}, headers: ORIGIN })
    expect((await as(token)('/projects')).status).toBe(401)
    expect((await admin('/admin/users/u1', { method: 'DELETE', headers: ORIGIN })).status).toBe(200)
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM cli_tokens WHERE user_id = ?').get('u1')).toEqual({ n: 0 })
  })
})
