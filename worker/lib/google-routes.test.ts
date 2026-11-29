// Google sign-in end to end on the real migrations, with Google's token endpoint and keys faked at fetch and ID
// tokens signed by an RSA key made here.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { b64url } from './auth-utils'
import { clearJwksCache, codeChallenge, GOOGLE_JWKS_URL, GOOGLE_TOKEN_URL } from './google'
import { addUser, browser, testEnv, type TestEnv } from './test-app'

const CLIENT_ID = 'test-client.apps.googleusercontent.com'
const GOOGLE = { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: 'test-secret', GOOGLE_ALLOWED_DOMAINS: 'example.com' }

let key: CryptoKeyPair
let otherKey: CryptoKeyPair
let t: TestEnv
/** What the fake token endpoint answers with; a function of the request so tests can sign with the flow's nonce. */
let tokenAnswer: (form: URLSearchParams) => Promise<Response>
let tokenRequests: URLSearchParams[]

const rsa = () =>
  crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>

beforeAll(async () => {
  key = await rsa()
  otherKey = await rsa()
})

const enc = new TextEncoder()
async function jwt(claims: Record<string, unknown>, opts: { signer?: CryptoKey; kid?: string; alg?: string } = {}) {
  const h = b64url(enc.encode(JSON.stringify({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' })))
  const p = b64url(enc.encode(JSON.stringify(claims)))
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', opts.signer ?? key.privateKey, enc.encode(`${h}.${p}`)))
  return `${h}.${p}.${b64url(sig)}`
}

const claimsFor = (nonce: string, over: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  azp: CLIENT_ID,
  sub: '1234567890',
  exp: Math.floor(Date.now() / 1000) + 3600,
  iat: Math.floor(Date.now() / 1000),
  nonce,
  email: 'ann@example.com',
  email_verified: true,
  hd: 'example.com',
  ...over,
})

function setup(vars: Partial<Env> = GOOGLE as Partial<Env>) {
  t = testEnv(vars)
  tokenRequests = []
  tokenAnswer = async () => new Response('{}', { status: 400 })
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url === GOOGLE_JWKS_URL) {
      const jwk = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
      return Response.json({ keys: [jwk] }, { headers: { 'cache-control': 'public, max-age=3600' } })
    }
    if (url === GOOGLE_TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body))
      tokenRequests.push(form)
      return tokenAnswer(form)
    }
    throw new Error(`unexpected fetch ${url}`)
  })
}

beforeEach(() => {
  clearJwksCache()
  setup()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Browser = ReturnType<typeof browser>

async function start(b: Browser, returnTo?: string) {
  const res = await b('/auth/google/start' + (returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`))
  expect(res.status).toBe(302)
  const url = new URL(res.headers.get('location')!)
  return { res, url, state: url.searchParams.get('state')!, nonce: url.searchParams.get('nonce')! }
}

/** The whole round trip: start, Google answers the code with a token from `token(nonce)`, the callback. */
async function signIn(opts: { b?: Browser; returnTo?: string; claims?: Record<string, unknown>; token?: (nonce: string) => Promise<string> } = {}) {
  const b = opts.b ?? browser(t)
  const { state, nonce } = await start(b, opts.returnTo)
  const token = opts.token ?? ((n: string) => jwt(claimsFor(n, opts.claims)))
  tokenAnswer = async () => Response.json({ id_token: await token(nonce), access_token: 'x', token_type: 'Bearer' })
  const res = await b(`/auth/google/callback?code=c0de&state=${state}`)
  expect(res.status).toBe(302)
  return { b, res, location: res.headers.get('location')!, state }
}

const me = async (b: Browser) => ((await (await b('/auth/me')).json()) as { user: { email: string; isAdmin: boolean } | null }).user
const sessions = () => (t.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n

describe('google sign-in config', () => {
  it('is on when the client id, secret and allowed domains are all set', async () => {
    expect(await (await browser(t)('/auth/config')).json()).toMatchObject({ google: true })
  })

  it.each([
    ['no client id', { GOOGLE_CLIENT_ID: '' }],
    ['no secret', { GOOGLE_CLIENT_SECRET: '' }],
    ['no allowed domains', { GOOGLE_ALLOWED_DOMAINS: ' , ' }],
  ])('is off with %s: config says so and the routes 404', async (_, off) => {
    setup({ ...GOOGLE, ...off } as Partial<Env>)
    const b = browser(t)
    expect(await (await b('/auth/config')).json()).toMatchObject({ google: false })
    expect((await b('/auth/google/start')).status).toBe(404)
    expect((await b('/auth/google/callback?code=x&state=y')).status).toBe(404)
  })
})

describe('google sign-in start', () => {
  it('redirects to Google with the client id, redirect URI, PKCE S256, state, nonce and hd', async () => {
    const b = browser(t)
    const { res, url, state, nonce } = await start(b)
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    const q = url.searchParams
    expect(q.get('client_id')).toBe(CLIENT_ID)
    expect(q.get('redirect_uri')).toBe('http://localhost:5299/api/auth/google/callback')
    expect(q.get('response_type')).toBe('code')
    expect(q.get('scope')).toBe('openid email')
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('code_challenge')).toMatch(/^[\w-]{43}$/)
    expect(q.get('hd')).toBe('example.com')
    expect(state).toMatch(/^[\w-]{43}$/)
    expect(nonce).toMatch(/^[\w-]{43}$/)
    expect(nonce).not.toBe(state)
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('hs_google='))!
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/SameSite=Lax/i)
    expect(cookie).toMatch(/Path=\/api\/auth\/google/)
    expect(cookie).toMatch(/Max-Age=600/)
    // the verifier stays server side: not in the URL
    const flow = JSON.parse(atob(b.jar.get('hs_google')!.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')))
    expect(flow.state).toBe(state)
    expect(url.toString()).not.toContain(flow.verifier)
  })

  it('uses APP_URL for the redirect URI in production, and any Workspace domain as the hint for several', async () => {
    setup({ ...GOOGLE, APP_URL: 'https://houston.example.com', GOOGLE_ALLOWED_DOMAINS: 'example.com, example.org' } as Partial<Env>)
    const { url } = await start(browser(t))
    expect(url.searchParams.get('redirect_uri')).toBe('https://houston.example.com/api/auth/google/callback')
    expect(url.searchParams.get('hd')).toBe('*')
  })
})

describe('google sign-in callback', () => {
  it('signs an existing user in with a session like a magic link, and exchanges the code with the secret and verifier', async () => {
    addUser(t, 'u1', 'ann@example.com')
    const { b, location } = await signIn({ claims: { email: 'Ann@Example.com' } })
    expect(location).toBe('/')
    expect(await me(b)).toMatchObject({ email: 'ann@example.com', isAdmin: false })
    const s = t.sqlite.prepare('SELECT id, user_id FROM sessions').all() as { id: string; user_id: string }[]
    expect(s).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{64}$/), user_id: 'u1' }])
    expect((t.sqlite.prepare("SELECT last_seen_at FROM users WHERE id = 'u1'").get() as { last_seen_at: number }).last_seen_at).toBeGreaterThan(0)
    expect(b.jar.has('hs_google')).toBe(false)

    const [form] = tokenRequests
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(form.get('code')).toBe('c0de')
    expect(form.get('client_id')).toBe(CLIENT_ID)
    expect(form.get('client_secret')).toBe('test-secret')
    expect(form.get('redirect_uri')).toBe('http://localhost:5299/api/auth/google/callback')
    expect(form.get('code_verifier')).toMatch(/^[\w-]{43,128}$/)
  })

  it('sends the verifier whose S256 is the challenge it started with', async () => {
    addUser(t, 'u1', 'ann@example.com')
    const b = browser(t)
    const { url, state, nonce } = await start(b)
    tokenAnswer = async () => Response.json({ id_token: await jwt(claimsFor(nonce)) })
    await b(`/auth/google/callback?code=c0de&state=${state}`)
    expect(await codeChallenge(tokenRequests[0].get('code_verifier')!)).toBe(url.searchParams.get('code_challenge'))
  })

  it('returns to a safe return_to only', async () => {
    addUser(t, 'u1', 'ann@example.com')
    expect((await signIn({ returnTo: '/traces?service=api' })).location).toBe('/traces?service=api')
    for (const bad of ['//evil.example', 'https://evil.example/', '/\\evil.example', 'javascript:alert(1)'])
      expect((await signIn({ returnTo: bad })).location, bad).toBe('/')
  })

  it('refuses an unknown user with the neutral error, keeping return_to, and creates nobody', async () => {
    const { b, location } = await signIn({ returnTo: '/traces', claims: { email: 'stranger@example.com' } })
    expect(location).toBe('/login?error=google_refused&returnTo=%2Ftraces')
    expect(await me(b)).toBeNull()
    expect(sessions()).toBe(0)
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'stranger@example.com'").get()).toEqual({ n: 0 })
  })

  it('refuses a disabled user the same way', async () => {
    addUser(t, 'u1', 'ann@example.com')
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u1'").run()
    expect((await signIn()).location).toBe('/login?error=google_refused')
    expect(sessions()).toBe(0)
  })

  it.each([
    ['hd of another domain', { hd: 'other.example' }],
    ['an address on another domain', { email: 'ann@other.example' }],
    ['no hd (a consumer account)', { hd: undefined }],
  ])('refuses %s the same way', async (_, claims) => {
    addUser(t, 'u1', 'ann@example.com')
    addUser(t, 'u2', 'ann@other.example')
    expect((await signIn({ claims })).location).toBe('/login?error=google_refused')
    expect(sessions()).toBe(0)
  })

  it.each([
    ['false', { email_verified: false }],
    ['missing', { email_verified: undefined }],
  ])('refuses an unverified email (%s)', async (_, claims) => {
    addUser(t, 'u1', 'ann@example.com')
    expect((await signIn({ claims })).location).toBe('/login?error=google_refused')
    expect(sessions()).toBe(0)
  })

  it.each([
    ['nonce', (n: string) => jwt(claimsFor(n, { nonce: 'not-the-nonce' }))],
    ['aud', (n: string) => jwt(claimsFor(n, { aud: 'someone-else.apps.googleusercontent.com' }))],
    ['iss', (n: string) => jwt(claimsFor(n, { iss: 'https://accounts.evil.example' }))],
    ['signature', (n: string) => jwt(claimsFor(n), { signer: otherKey.privateKey })],
    ['kid', (n: string) => jwt(claimsFor(n), { kid: 'unknown' })],
    ['alg', async (n: string) => (await jwt(claimsFor(n), { alg: 'none' })).replace(/[^.]+$/, '')],
    ['expiry', (n: string) => jwt(claimsFor(n, { exp: Math.floor(Date.now() / 1000) - 600 }))],
    ['shape', async () => 'not.a-jwt'],
  ])('refuses a token with a bad %s', async (_, token) => {
    addUser(t, 'u1', 'ann@example.com')
    const { b, location } = await signIn({ token })
    expect(location).toBe('/login?error=google_failed')
    expect(await me(b)).toBeNull()
    expect(sessions()).toBe(0)
  })

  it('refuses a bad, missing, replayed, forged or expired state', async () => {
    addUser(t, 'u1', 'ann@example.com')
    const failed = '/login?error=google_failed'
    tokenAnswer = async () => Response.json({ id_token: 'unused' })

    // wrong state for this browser's flow
    const b = browser(t)
    await start(b)
    expect((await b('/auth/google/callback?code=c0de&state=guess')).headers.get('location')).toBe(failed)

    // a callback in a browser that never started (e.g. a link sent by someone else)
    const { state } = await start(browser(t))
    expect((await browser(t)(`/auth/google/callback?code=c0de&state=${state}`)).headers.get('location')).toBe(failed)

    // a flow cookie that isn't ours
    const c = browser(t)
    const { state: s2 } = await start(c)
    const [payload, sig] = c.jar.get('hs_google')!.split('.')
    const forged = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
    c.jar.set('hs_google', `${b64url(enc.encode(JSON.stringify({ ...forged, returnTo: '/admin/users' })))}.${sig}`)
    expect((await c(`/auth/google/callback?code=c0de&state=${s2}`)).headers.get('location')).toBe(failed)

    // replay: the flow cookie is gone after the first callback
    const ok = await signIn()
    expect(ok.location).toBe('/')
    expect((await ok.b(`/auth/google/callback?code=c0de&state=${ok.state}`)).headers.get('location')).toBe(failed)

    // a flow older than ten minutes
    const d = browser(t)
    const { state: s3 } = await start(d)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000)
    expect((await d(`/auth/google/callback?code=c0de&state=${s3}`)).headers.get('location')).toBe(failed)
    expect(tokenRequests).toHaveLength(1) // only the good one reached Google
  })

  it('says cancelled when the person declines at Google, and failed when the code exchange fails', async () => {
    const b = browser(t)
    const { state } = await start(b)
    expect((await b(`/auth/google/callback?error=access_denied&state=${state}`)).headers.get('location')).toBe('/login?error=google_cancelled')

    addUser(t, 'u1', 'ann@example.com')
    const c = browser(t)
    const { state: s2 } = await start(c)
    tokenAnswer = async () => Response.json({ error: 'invalid_grant' }, { status: 400 })
    expect((await c(`/auth/google/callback?code=c0de&state=${s2}`)).headers.get('location')).toBe('/login?error=google_failed')
    expect(sessions()).toBe(0)
  })

  it('bootstraps ADMIN_EMAIL once, through the same path as magic links', async () => {
    const { b, location } = await signIn({ claims: { email: 'root@example.com' } })
    expect(location).toBe('/')
    expect(await me(b)).toMatchObject({ email: 'root@example.com', isAdmin: true })
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM app_state WHERE key = 'admin_bootstrapped_at'").get()).toEqual({ n: 1 })

    // once only: deleted, the address is ordinary and gets nothing
    t.sqlite.prepare('DELETE FROM sessions').run()
    t.sqlite.prepare("DELETE FROM users WHERE email = 'root@example.com'").run()
    expect((await signIn({ claims: { email: 'root@example.com' } })).location).toBe('/login?error=google_refused')
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'root@example.com'").get()).toEqual({ n: 0 })
  })

  it('does not bootstrap ADMIN_EMAIL from a domain that is not allowed', async () => {
    setup({ ...GOOGLE, ADMIN_EMAIL: 'root@other.example' } as Partial<Env>)
    expect((await signIn({ claims: { email: 'root@other.example', hd: 'other.example' } })).location).toBe('/login?error=google_refused')
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 })
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM app_state').get()).toEqual({ n: 0 })
  })
})
