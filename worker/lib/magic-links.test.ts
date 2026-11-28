import { beforeEach, describe, expect, it } from 'vitest'
import { BOOTSTRAP_KEY, LINK_COOLDOWN, LINK_TTL, bootstrapAdmin, issueLink, redeemLink } from './magic-links'
import { addUser, testEnv, type TestEnv } from './test-app'

let t: TestEnv
const db = () => t.env.DB

beforeEach(() => {
  t = testEnv()
  addUser(t, 'u1', 'a@example.com')
})

describe('sign-in links', () => {
  it('are only issued to existing, enabled users', async () => {
    expect(await issueLink(db(), { email: 'A@Example.com ' })).toBeTypeOf('string')
    expect(await issueLink(db(), { email: 'nobody@example.com' })).toBeNull()
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u1'").run()
    expect(await issueLink(db(), { email: 'a@example.com', cooldown: false })).toBeNull()
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'nobody@example.com'").get()).toEqual({ n: 0 })
  })

  it('are stored hashed', async () => {
    const token = (await issueLink(db(), { email: 'a@example.com' }))!
    const rows = t.sqlite.prepare('SELECT token_hash FROM magic_links').all() as { token_hash: string }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].token_hash).not.toContain(token)
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('work once', async () => {
    const token = await issueLink(db(), { email: 'a@example.com', returnTo: '/projects' })
    expect(await redeemLink(db(), token)).toEqual({ userId: 'u1', returnTo: '/projects' })
    expect(await redeemLink(db(), token)).toBe('used')
  })

  it('expire after 15 minutes', async () => {
    const now = 1_000_000
    const token = await issueLink(db(), { email: 'a@example.com', now })
    expect(await redeemLink(db(), token, now + LINK_TTL)).toBe('expired')
    const fresh = await issueLink(db(), { email: 'a@example.com', now: now + LINK_COOLDOWN + 1 })
    expect(await redeemLink(db(), fresh, now + LINK_COOLDOWN + LINK_TTL)).toMatchObject({ userId: 'u1' })
  })

  it('stop working when the user is disabled', async () => {
    const token = await issueLink(db(), { email: 'a@example.com' })
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u1'").run()
    expect(await redeemLink(db(), token)).toBe('invalid')
  })

  it('reject unknown and malformed tokens', async () => {
    for (const tok of [undefined, 42, '', 'short', 'x'.repeat(43), 'bad token with spaces!!!!!']) expect(await redeemLink(db(), tok)).toBe('invalid')
  })

  it('keep the return path on this site', async () => {
    const token = await issueLink(db(), { email: 'a@example.com', returnTo: '//evil.example' })
    expect(await redeemLink(db(), token)).toMatchObject({ returnTo: '/' })
  })

  it('are not issued twice within the cooldown', async () => {
    const now = 5_000_000
    expect(await issueLink(db(), { email: 'a@example.com', now })).toBeTypeOf('string')
    expect(await issueLink(db(), { email: 'a@example.com', now: now + 1000 })).toBeNull()
    expect(await issueLink(db(), { email: 'a@example.com', now: now + 1000, cooldown: false })).toBeTypeOf('string')
  })
})

describe('ADMIN_EMAIL', () => {
  const isAdmin = (email: string) => (t.sqlite.prepare('SELECT is_admin FROM users WHERE email = ?').get(email) as { is_admin: number } | undefined)?.is_admin
  const ask = (email: string) => issueLink(db(), { email, adminEmail: 'root@example.com', cooldown: false })

  it('creates the first admin when it asks for a link, and records it', async () => {
    expect(await ask('Root@example.com')).toBeTypeOf('string')
    expect(isAdmin('root@example.com')).toBe(1)
    expect(t.sqlite.prepare('SELECT key FROM app_state').all()).toEqual([{ key: BOOTSTRAP_KEY }])
  })

  it('promotes an existing user', async () => {
    addUser(t, 'r', 'root@example.com')
    await ask('root@example.com')
    expect(isAdmin('root@example.com')).toBe(1)
  })

  it('only works once: demoted, the address gets nothing back', async () => {
    await ask('root@example.com')
    t.sqlite.prepare("UPDATE users SET is_admin = 0 WHERE email = 'root@example.com'").run()
    expect(await ask('root@example.com')).toBeTypeOf('string')
    expect(isAdmin('root@example.com')).toBe(0)
  })

  it('only works once: deleted, the address is a stranger', async () => {
    await ask('root@example.com')
    t.sqlite.prepare("DELETE FROM users WHERE email = 'root@example.com'").run()
    expect(await ask('root@example.com')).toBeNull()
    expect(isAdmin('root@example.com')).toBeUndefined()
  })

  it('a later ADMIN_EMAIL means nothing either', async () => {
    await ask('root@example.com')
    await issueLink(db(), { email: 'a@example.com', adminEmail: 'a@example.com' })
    expect(isAdmin('a@example.com')).toBe(0)
  })

  it('does nothing for other addresses, or when unset', async () => {
    await ask('a@example.com')
    expect(isAdmin('a@example.com')).toBe(0)
    await bootstrapAdmin(db(), '')
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 })
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM app_state').get()).toEqual({ n: 0 })
  })

  it('does not re-enable a disabled account', async () => {
    addUser(t, 'r', 'root@example.com')
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'r'").run()
    expect(await ask('root@example.com')).toBeNull()
  })
})
