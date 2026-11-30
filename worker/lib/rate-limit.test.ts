import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { allowed, type Limiter } from './rate-limit'
import { browser, testEnv, type TestEnv } from './test-app'

const fake = (ok: (key: string) => boolean) => {
  const keys: string[] = []
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success: ok(key) }) } satisfies Limiter & { keys: string[] }
}

afterEach(() => vi.restoreAllMocks())

describe('allowed', () => {
  it('lets everything through without a binding, warning once per name', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await allowed(undefined, 'TEST_MISSING', 'k')).toBe(true)
    expect(await allowed(undefined, 'TEST_MISSING', 'k')).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('asks the binding with the key and answers its verdict', async () => {
    const f = fake((k) => k.endsWith(':ok'))
    expect(await allowed(f, 'T', 'ok')).toBe(true)
    expect(await allowed(f, 'T', 'no')).toBe(false)
    expect(f.keys).toEqual(['houston:T:ok', 'houston:T:no'])
  })

  it('lets the request through when the binding throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await allowed({ limit: async () => Promise.reject(new Error('down')) }, 'T', 'k')).toBe(true)
  })
})

describe('AUTH_LIMIT on the sign-in starts', () => {
  let t: TestEnv
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    t = testEnv()
  })

  it('refuses POST /auth/cli/start over the limit with 429 and Retry-After, keyed by client IP', async () => {
    const f = fake(() => false)
    t.env.AUTH_LIMIT = f as unknown as RateLimit
    const res = await browser(t)('/auth/cli/start', { body: { name: 'x' }, headers: { 'cf-connecting-ip': '192.0.2.7' } })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(await res.json()).toMatchObject({ error: 'rate_limited' })
    expect(f.keys).toEqual(['houston:AUTH_LIMIT:192.0.2.7'])
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM cli_logins').get()).toEqual({ n: 0 })
  })

  it('refuses POST /auth/magic-link over the limit, and issues no link', async () => {
    t.env.AUTH_LIMIT = fake(() => false) as unknown as RateLimit
    const res = await browser(t)('/auth/magic-link', { body: { email: 'root@example.com' } })
    expect(res.status).toBe(429)
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM magic_links').get()).toEqual({ n: 0 })
  })

  it('lets both through under the limit', async () => {
    t.env.AUTH_LIMIT = fake(() => true) as unknown as RateLimit
    expect((await browser(t)('/auth/cli/start', { body: { name: 'x' } })).status).toBe(200)
    expect((await browser(t)('/auth/magic-link', { body: { email: 'root@example.com' } })).status).toBe(200)
  })
})
