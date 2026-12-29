// The MCP server's sign-in, connections and switch, on the real app: /oauth and /.well-known through the Worker's fetch,
// consent and connections through a signed-in browser. Client documents come from a stubbed fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Connection, ConsentRequest } from '../../shared/mcp'
import { b64url, sha256Hex } from './auth-utils'
import { MAX_PENDING, parseScopes } from './mcp/oauth'
import { accessFor, ENDED_TTL, GRANT_IDLE, GRANT_MAX, pruneMcp, touchAccess } from './mcp/store'
import { SECURITY_HEADERS } from './security-headers'
import { browser, signedIn, testEnv, visitor, type TestEnv } from './test-app'

const SITE = 'http://localhost:5299'
const RESOURCE = `${SITE}/mcp`
const ORIGIN = { origin: SITE }
const CLIENT = 'https://app.example.com/oauth/client.json'
const BACK = 'https://app.example.com/callback'
const LOCAL = 'https://cli.example.com/client.json'
const VERIFIER = 'v'.repeat(50)
const MINUTE = 60_000
const DAY = 86_400_000

const docs: Record<string, unknown> = {
  [CLIENT]: { client_id: CLIENT, client_name: 'An app', redirect_uris: [BACK] },
  [LOCAL]: { client_id: LOCAL, client_name: 'A tool', redirect_uris: ['http://127.0.0.1/cb', 'http://localhost/cb'] },
}

type Browser = ReturnType<typeof browser>
let t: TestEnv
let visit: ReturnType<typeof visitor>
let b: Browser

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2030, 0, 1) })
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (docs[url] ? Response.json(docs[url]) : new Response('no', { status: 404 }))))
  t = testEnv()
  visit = visitor(t)
  b = await signedIn(t, 'u1', 'a@example.com')
  t.sqlite.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() + 400 * DAY)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms)
const db = () => t.env.DB
const count = (table: string) => (t.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
const challenge = async () => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER))))

type Over = Record<string, string | undefined>
async function authorize(over: Over = {}) {
  const q = { client_id: CLIENT, redirect_uri: BACK, response_type: 'code', code_challenge: await challenge(), code_challenge_method: 'S256', scope: 'mcp:read mcp:write', state: 'st', resource: RESOURCE, ...over }
  return visit(`/oauth/authorize?${new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => e[1] !== undefined))}`)
}
async function pending(over: Over = {}) {
  const res = await authorize(over)
  expect(res.status).toBe(302)
  const m = /^\/consent\?request=([0-9a-f-]{36})$/.exec(res.headers.get('location')!)
  expect(m, res.headers.get('location')!).toBeTruthy()
  return m![1]
}
const decideAs = (who: Browser, requestId: string, approve = true, headers: Record<string, string> = ORIGIN) => who('/oauth/consent', { body: { requestId, approve }, headers })
async function codeFor(who = b, over: Over = {}) {
  const res = await decideAs(who, await pending(over))
  expect(res.status).toBe(200)
  return new URL(((await res.json()) as { redirectTo: string }).redirectTo).searchParams.get('code')!
}
const post = (path: string, form: Record<string, string>) => visit(path, { method: 'POST', body: new URLSearchParams(form) })
const exchange = (code: string, over: Record<string, string> = {}) => post('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: CLIENT, redirect_uri: BACK, resource: RESOURCE, ...over })
const refresh = (refresh_token: string, over: Record<string, string> = {}) => post('/oauth/token', { grant_type: 'refresh_token', refresh_token, client_id: CLIENT, ...over })
type Tokens = { access_token: string; refresh_token: string; expires_in: number; scope: string }
const tokens = async (res: Response) => {
  expect(res.status).toBe(200)
  return (await res.json()) as Tokens
}
const connect = async (who = b, over: Over = {}) => tokens(await exchange(await codeFor(who, over)))
const refused = async (res: Response, error = 'invalid_grant') => {
  expect(res.status).toBe(400)
  expect(await res.json()).toMatchObject({ error })
}
const access = (x: Tokens) => accessFor(db(), x.access_token, RESOURCE)
const list = async (who = b) => ((await (await who('/connections')).json()) as { connections: Connection[] }).connections

describe('discovery', () => {
  it('describes the resource and the server, to any origin and without credentials', async () => {
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await visit(p, { headers: { origin: 'https://app.example.com' } })
      expect(await res.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [SITE], scopes_supported: ['mcp:read', 'mcp:write'] })
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      expect(res.headers.get('access-control-allow-credentials')).toBeNull()
    }
    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const m = (await (await visit(p)).json()) as Record<string, unknown>
      expect(m).toMatchObject({ issuer: SITE, token_endpoint: `${SITE}/oauth/token`, code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true })
      expect(m).not.toHaveProperty('registration_endpoint')
    }
  })

  it('is APP_URL in production, whatever host was asked', async () => {
    t.env.APP_URL = 'https://houston.example.com/'
    expect(await (await visit('/.well-known/oauth-protected-resource')).json()).toMatchObject({ resource: 'https://houston.example.com/mcp' })
  })

  it('answers 404 for an unknown document, and for /mcp until it exists', async () => {
    for (const p of ['/.well-known/other', '/.well-known/oauth-protected-resource/other', '/oauth/other', '/mcp']) {
      const res = await visit(p)
      expect(res.status, p).toBe(404)
      expect(res.headers.get('content-security-policy')).toBe(SECURITY_HEADERS['Content-Security-Policy'])
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
  })

  it('answers a preflight on the token routes, and offers authorize to no origin', async () => {
    for (const p of ['/oauth/token', '/oauth/revoke']) {
      const res = await visit(p, { method: 'OPTIONS', headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' } })
      expect(res.status).toBe(204)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
    }
    expect((await authorize()).headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('authorize', () => {
  it('shows a page, never a redirect, until the client and its redirect are known', async () => {
    const cases: Over[] = [{ client_id: undefined }, { client_id: 'https://10.0.0.1/c.json' }, { client_id: 'https://gone.example.com/c.json' }, { redirect_uri: undefined }, { redirect_uri: 'https://evil.example/' }]
    for (const over of cases) {
      const res = await authorize(over)
      expect(res.status, JSON.stringify(over)).toBe(400)
      expect(res.headers.get('location')).toBeNull()
      expect(res.headers.get('content-type')).toContain('text/html')
    }
    expect(count('oauth_requests')).toBe(0)
    expect(vi.mocked(fetch).mock.calls.map((c) => String(c[0]))).not.toContain('https://10.0.0.1/c.json')
  })

  it('then sends errors back with state and iss', async () => {
    const cases: [Over, string][] = [
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ scope: 'mcp:read admin' }, 'invalid_scope'],
      [{ resource: undefined }, 'invalid_target'],
      [{ resource: 'https://other.example.com/mcp' }, 'invalid_target'],
    ]
    for (const [over, error] of cases) {
      const to = new URL((await authorize(over)).headers.get('location')!)
      expect(to.origin + to.pathname).toBe(BACK)
      expect(Object.fromEntries(to.searchParams)).toMatchObject({ error, state: 'st', iss: SITE })
    }
  })

  it('stops at too many undecided requests, before fetching anything', async () => {
    const ins = t.sqlite.prepare("INSERT INTO oauth_requests (id, client_id, client_name, redirect_uri, scopes, resource, code_challenge, created_at, expires_at) VALUES (?, 'c', 'c', 'r', 's', 'r', 'c', 0, ?)")
    for (let i = 0; i < MAX_PENDING; i++) ins.run(`r${i}`, Date.now() + MINUTE)
    expect((await authorize()).status).toBe(503)
    expect(fetch).not.toHaveBeenCalled()
    pass(MINUTE)
    expect((await authorize()).status).toBe(302)
  })

  it('takes AUTH_LIMIT per address', async () => {
    t.env.AUTH_LIMIT = { limit: async () => ({ success: false }) } as unknown as RateLimit
    const res = await authorize()
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
  })

  it('reads by default; writing includes reading', () => {
    expect(parseScopes(undefined)).toEqual(['mcp:read'])
    expect(parseScopes('mcp:write')).toEqual(['mcp:read', 'mcp:write'])
    expect(parseScopes('mcp:read other')).toBeNull()
  })
})

describe('consent', () => {
  it('shows who asks, where they return to and what for', async () => {
    const id = await pending()
    const res = await b(`/oauth/consent/${id}`)
    expect(await res.json()).toEqual({ request: { id, clientName: 'An app', clientHost: 'app.example.com', redirectHost: 'app.example.com', loopbackOnly: false, scopes: ['mcp:read', 'mcp:write'] } })
    const local = await pending({ client_id: LOCAL, redirect_uri: 'http://127.0.0.1:4242/cb' })
    expect(((await (await b(`/oauth/consent/${local}`)).json()) as { request: ConsentRequest }).request).toMatchObject({ redirectHost: '127.0.0.1:4242', loopbackOnly: true })
  })

  it('needs a browser session and, to decide, our own Origin', async () => {
    const id = await pending()
    expect((await browser(t)(`/oauth/consent/${id}`)).status).toBe(401)
    expect((await decideAs(browser(t), id)).status).toBe(401)
    expect((await decideAs(b, id, true, {})).status).toBe(403)
    expect((await decideAs(b, id, true, { origin: 'https://evil.example' })).status).toBe(403)
    // a CLI token of the same user can't approve
    const raw = 'hsc_' + 'a'.repeat(43)
    t.sqlite.prepare("INSERT INTO cli_tokens (id, user_id, name, prefix, token_hash, created_at, expires_at) VALUES ('t1', 'u1', 'n', 'p', ?, 0, ?)").run(await sha256Hex(raw), Date.now() + DAY)
    const bearer = { authorization: `Bearer ${raw}` }
    expect((await browser(t)('/connections', { headers: bearer })).status).toBe(200)
    expect((await browser(t)(`/oauth/consent/${id}`, { headers: bearer })).status).toBe(401)
    expect((await decideAs(browser(t), id, true, { ...ORIGIN, ...bearer })).status).toBe(401)
    expect((await b(`/oauth/consent/${id}`)).status).toBe(200)
  })

  it('takes a decision, not a guess', async () => {
    const id = await pending()
    for (const body of [{ requestId: id }, { requestId: id, approve: 'yes' }, null]) expect((await b('/oauth/consent', { method: 'POST', body, headers: ORIGIN })).status).toBe(400)
    expect((await b('/oauth/consent', { body: { requestId: {}, approve: true }, headers: ORIGIN })).status).toBe(404)
  })

  it('declining goes back with access_denied and makes nothing', async () => {
    const id = await pending()
    const to = new URL(((await (await decideAs(b, id, false)).json()) as { redirectTo: string }).redirectTo)
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ error: 'access_denied', state: 'st', iss: SITE })
    expect((await decideAs(b, id)).status).toBe(404)
    expect(count('mcp_grants')).toBe(0)
  })

  it('approves once, within 10 minutes', async () => {
    const id = await pending()
    const to = new URL(((await (await decideAs(b, id)).json()) as { redirectTo: string }).redirectTo)
    expect(to.origin + to.pathname).toBe(BACK)
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ code: expect.stringMatching(/^[\w-]{43}$/), state: 'st', iss: SITE })
    expect((await decideAs(b, id)).status).toBe(404)
    expect((await b(`/oauth/consent/${id}`)).status).toBe(404)
    // no connection until the code is exchanged
    expect(await list()).toEqual([])
    const late = await pending()
    pass(10 * MINUTE)
    expect((await b(`/oauth/consent/${late}`)).status).toBe(404)
    expect((await decideAs(b, late)).status).toBe(404)
  })
})

describe('the code', () => {
  it('gives tokens for whoever approved, stored only as hashes', async () => {
    const other = await signedIn(t, 'u2', 'b@example.com', true)
    const res = await exchange(await codeFor(other))
    expect(res.headers.get('cache-control')).toBe('no-store')
    const x = await tokens(res)
    expect(x).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'mcp:read mcp:write' })
    expect(await access(x)).toMatchObject({ user: { id: 'u2', email: 'b@example.com', isAdmin: true }, clientId: CLIENT, scopes: ['mcp:read', 'mcp:write'] })
    const stored = JSON.stringify([t.sqlite.prepare('SELECT * FROM mcp_tokens').all(), t.sqlite.prepare('SELECT * FROM oauth_requests').all()])
    expect(stored).not.toContain(x.access_token)
    expect(stored).not.toContain(x.refresh_token)
  })

  it('is spent by a wrong verifier', async () => {
    const code = await codeFor()
    await refused(await exchange(code, { code_verifier: 'w'.repeat(50) }))
    await refused(await exchange(code))
    expect(count('mcp_grants')).toBe(0)
  })

  it('works only for its client, redirect and resource', async () => {
    await refused(await exchange(await codeFor(), { client_id: LOCAL }))
    await refused(await exchange(await codeFor(), { redirect_uri: 'https://app.example.com/other' }))
    await refused(await exchange(await codeFor(), { resource: 'https://other.example.com/mcp' }), 'invalid_target')
    await refused(await exchange('nope'))
  })

  it('used twice ends the connection it made', async () => {
    const code = await codeFor()
    const x = await tokens(await exchange(code))
    await refused(await exchange(code))
    expect(await access(x)).toBeNull()
    await refused(await refresh(x.refresh_token))
    expect(await list()).toMatchObject([{ revokeReason: 'code_reused' }])
  })

  it('exchanged twice at once gives at most one pair', async () => {
    const code = await codeFor()
    const all = await Promise.all([exchange(code), exchange(code)])
    expect(all.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1)
    expect(count('mcp_grants')).toBe(1)
  })

  it('lasts a minute', async () => {
    const code = await codeFor()
    pass(MINUTE)
    await refused(await exchange(code))
  })

  it('gives nothing to a user disabled since they approved, even if nothing else was cleaned up', async () => {
    const code = await codeFor()
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u1'").run()
    await refused(await exchange(code))
    expect(count('mcp_grants') + count('mcp_tokens')).toBe(0)
  })

  it('leaves the code unspent when the batch fails', async () => {
    const code = await codeFor()
    t.sqlite.exec("CREATE TRIGGER boom BEFORE INSERT ON mcp_tokens BEGIN SELECT RAISE(ABORT, 'boom'); END")
    expect((await exchange(code)).status).toBe(500)
    t.sqlite.exec('DROP TRIGGER boom')
    await tokens(await exchange(code))
  })

  it('takes a form, each parameter once, and only the two grant types', async () => {
    await refused(await visit('/oauth/token', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }), 'invalid_request')
    await refused(await post('/oauth/token', { grant_type: 'password' }), 'unsupported_grant_type')
    const code = await codeFor()
    const twice = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: CLIENT, redirect_uri: BACK })
    twice.append('code', code)
    await refused(await visit('/oauth/token', { method: 'POST', body: twice }), 'invalid_request')
    await refused(await post('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'x'.repeat(20_000) }), 'invalid_request')
  })

  it('and the token routes take MCP_LIMIT per address', async () => {
    const keys: string[] = []
    t.env.MCP_LIMIT = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) } as unknown as RateLimit
    for (const p of ['/oauth/token', '/oauth/revoke']) {
      const res = await visit(p, { method: 'POST', body: new URLSearchParams({ token: 'x' }), headers: { 'cf-connecting-ip': '192.0.2.1' } })
      expect(res.status).toBe(429)
      expect(res.headers.get('retry-after')).toBe('60')
    }
    expect(new Set(keys)).toEqual(new Set(['houston:MCP_LIMIT:ip:192.0.2.1']))
  })
})

describe('refresh', () => {
  it('gives a new pair each time', async () => {
    const a = await connect()
    const c = await tokens(await refresh(a.refresh_token))
    const d = await tokens(await refresh(c.refresh_token))
    expect(new Set([a, c, d].flatMap((x) => [x.access_token, x.refresh_token])).size).toBe(6)
    expect(await access(d)).toBeTruthy()
  })

  it('answers a prompt retry with the same pair', async () => {
    const a = await connect()
    const c = await tokens(await refresh(a.refresh_token))
    pass(20_000)
    const again = await tokens(await refresh(a.refresh_token))
    expect([again.access_token, again.refresh_token]).toEqual([c.access_token, c.refresh_token])
    expect(again.expires_in).toBe(3580)
    expect(await access(c)).toBeTruthy()
  })

  it('two at once get the same pair, and the connection lives', async () => {
    const a = await connect()
    const [c, d] = await Promise.all([refresh(a.refresh_token), refresh(a.refresh_token)].map(async (r) => tokens(await r)))
    expect(d.refresh_token).toBe(c.refresh_token)
    expect(count('mcp_tokens')).toBe(4)
    await tokens(await refresh(c.refresh_token))
  })

  it('reused after the grace ends the connection', async () => {
    const a = await connect()
    const c = await tokens(await refresh(a.refresh_token))
    pass(30_001)
    await refused(await refresh(a.refresh_token))
    expect(await access(c)).toBeNull()
    await refused(await refresh(c.refresh_token))
    expect(await list()).toMatchObject([{ revokeReason: 'refresh_reused' }])
  })

  it('reused once its successor was used ends the connection, inside the grace too', async () => {
    const a = await connect()
    const c = await tokens(await refresh(a.refresh_token))
    const d = await tokens(await refresh(c.refresh_token))
    await refused(await refresh(a.refresh_token))
    expect(await access(d)).toBeNull()
  })

  it('belongs to one client and can’t widen', async () => {
    const a = await connect(b, { scope: 'mcp:read' })
    await refused(await refresh(a.refresh_token, { client_id: LOCAL }))
    await refused(await refresh(a.refresh_token, { scope: 'mcp:write' }), 'invalid_scope')
    await refused(await refresh(a.refresh_token, { resource: 'https://other.example.com/mcp' }), 'invalid_target')
    await refused(await refresh(a.access_token))
    await tokens(await refresh(a.refresh_token))
  })

  it('keeps an idle connection for 30 days and any for 90', async () => {
    let x = await connect()
    pass(GRANT_IDLE)
    await refused(await refresh(x.refresh_token))
    x = await connect()
    const start = Date.now()
    while (Date.now() + 29 * DAY < start + GRANT_MAX) {
      pass(29 * DAY)
      x = await tokens(await refresh(x.refresh_token))
    }
    pass(start + GRANT_MAX - 1000 - Date.now())
    x = await tokens(await refresh(x.refresh_token))
    expect(x.expires_in).toBe(1)
    pass(1000)
    await refused(await refresh(x.refresh_token))
    expect(await access(x)).toBeNull()
  })

  it('issues nothing if the connection ends between its check and its claim, and spends nothing if the batch fails', async () => {
    const a = await connect()
    const real = db().batch.bind(db())
    const spy = vi.spyOn(db(), 'batch').mockImplementationOnce(async (s) => {
      t.sqlite.prepare('UPDATE mcp_grants SET revoked_at = 1').run()
      return real(s)
    })
    const before = count('mcp_tokens')
    await refused(await refresh(a.refresh_token))
    expect(count('mcp_tokens')).toBe(before)
    spy.mockRestore()
    t.sqlite.prepare('UPDATE mcp_grants SET revoked_at = NULL').run()
    t.sqlite.exec("CREATE TRIGGER boom BEFORE INSERT ON mcp_tokens BEGIN SELECT RAISE(ABORT, 'boom'); END")
    expect((await refresh(a.refresh_token)).status).toBe(500)
    t.sqlite.exec('DROP TRIGGER boom')
    await tokens(await refresh(a.refresh_token))
  })
})

describe('an access token', () => {
  it('works for an hour, on this server only, and never as a refresh token', async () => {
    const a = await connect()
    expect(await accessFor(db(), a.access_token, 'https://other.example.com/mcp')).toBeNull()
    expect(await accessFor(db(), a.refresh_token, RESOURCE)).toBeNull()
    for (const v of [null, '', 'hsm_x', 'hsm_' + 'a'.repeat(43)]) expect(await accessFor(db(), v, RESOURCE)).toBeNull()
    pass(60 * MINUTE)
    expect(await access(a)).toBeNull()
  })

  it('reads the user live, and stops when they are disabled', async () => {
    const a = await connect()
    t.sqlite.prepare("UPDATE users SET is_admin = 1 WHERE id = 'u1'").run()
    expect((await access(a))?.user.isAdmin).toBe(true)
    t.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u1'").run()
    expect(await access(a)).toBeNull()
    await refused(await refresh(a.refresh_token))
  })

  it('marks its connection used at most once a minute', async () => {
    const a = await connect()
    const used = () => (t.sqlite.prepare('SELECT last_used_at FROM mcp_grants').get() as { last_used_at: number }).last_used_at
    const first = used()
    pass(MINUTE - 1)
    await touchAccess(db(), (await access(a))!)
    expect(used()).toBe(first)
    pass(1)
    await touchAccess(db(), (await access(a))!)
    expect(used()).toBe(Date.now())
  })

  it('is not an API token', async () => {
    const a = await connect()
    expect((await browser(t)('/projects', { headers: { authorization: `Bearer ${a.access_token}` } })).status).toBe(401)
  })
})

describe('revoke', () => {
  it('ends the connection by its refresh token, only itself by an access token', async () => {
    const a = await connect()
    expect((await post('/oauth/revoke', { token: a.access_token })).status).toBe(200)
    expect(await access(a)).toBeNull()
    const c = await tokens(await refresh(a.refresh_token))
    expect((await post('/oauth/revoke', { token: c.refresh_token, client_id: CLIENT })).status).toBe(200)
    expect(await access(c)).toBeNull()
    expect(await list()).toMatchObject([{ revokeReason: 'client' }])
  })

  it('answers the same for an unknown token or another client’s, and changes nothing', async () => {
    const a = await connect()
    expect((await post('/oauth/revoke', { token: 'nope' })).status).toBe(200)
    expect((await post('/oauth/revoke', { token: a.refresh_token, client_id: LOCAL })).status).toBe(200)
    expect(await access(a)).toBeTruthy()
  })
})

describe('connections', () => {
  it('are your own, to list and to revoke', async () => {
    const a = await connect()
    const other = await signedIn(t, 'u2', 'b@example.com', true)
    const [mine] = await list()
    expect(mine).toMatchObject({ clientName: 'An app', clientHost: 'app.example.com', scopes: ['mcp:read', 'mcp:write'], expiresAt: Date.now() + GRANT_IDLE, revokedAt: null })
    expect(await list(other)).toEqual([])
    expect((await other(`/connections/${mine.id}`, { method: 'DELETE', headers: ORIGIN })).status).toBe(404)
    expect((await browser(t)('/connections')).status).toBe(401)
    expect((await b(`/connections/${mine.id}`, { method: 'DELETE', headers: { origin: 'https://evil.example' } })).status).toBe(403)
    expect(await access(a)).toBeTruthy()
    expect((await b(`/connections/${mine.id}`, { method: 'DELETE', headers: ORIGIN })).status).toBe(200)
    expect(await access(a)).toBeNull()
    await refused(await refresh(a.refresh_token))
    expect((await b(`/connections/${mine.id}`, { method: 'DELETE', headers: ORIGIN })).status).toBe(404)
  })

  it('end when their user is disabled, for good, codes not collected included', async () => {
    const admin = await signedIn(t, 'root', 'root@example.com', true)
    const a = await connect()
    const code = await codeFor()
    expect((await admin('/admin/users/u1/disable', { body: {} })).status).toBe(200)
    expect((await admin('/admin/users/u1/enable', { body: {} })).status).toBe(200)
    expect(await access(a)).toBeNull()
    await refused(await refresh(a.refresh_token))
    await refused(await exchange(code))
  })

  it('go with a deleted user', async () => {
    const admin = await signedIn(t, 'root', 'root@example.com', true)
    const a = await connect()
    await codeFor()
    expect((await admin('/admin/users/u1', { method: 'DELETE' })).status).toBe(200)
    expect(await access(a)).toBeNull()
    expect(count('mcp_grants') + count('mcp_tokens') + count('oauth_requests')).toBe(0)
  })
})

describe('the switch', () => {
  let admin: Browser
  beforeEach(async () => void (admin = await signedIn(t, 'root', 'root@example.com', true)))
  const turn = (enabled: unknown) => admin('/admin/mcp', { method: 'PUT', body: { enabled }, headers: ORIGIN })

  it('is on until an admin turns it off', async () => {
    expect(await (await admin('/admin/mcp')).json()).toEqual({ enabled: true, url: RESOURCE })
    expect(await (await turn(false)).json()).toEqual({ enabled: false, url: RESOURCE })
    expect(await (await admin('/admin/mcp')).json()).toEqual({ enabled: false, url: RESOURCE })
    expect(await (await b('/connections')).json()).toMatchObject({ server: { enabled: false } })
    expect((await turn('no')).status).toBe(400)
  })

  it('is hidden from everyone else', async () => {
    expect((await b('/admin/mcp')).status).toBe(404)
    expect((await b('/admin/mcp', { method: 'PUT', body: { enabled: false } })).status).toBe(404)
    expect((await browser(t)('/admin/mcp')).status).toBe(401)
  })

  it('off: no new sign-in or refresh, but the documents and revoking work', async () => {
    const a = await connect()
    const code = await codeFor()
    const id = await pending()
    await turn(false)
    const res = await authorize()
    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toContain('text/html')
    for (const r of [await b(`/oauth/consent/${id}`), await decideAs(b, id)]) {
      expect(r.status).toBe(403)
      expect(await r.json()).toMatchObject({ error: 'mcp_disabled' })
    }
    for (const r of [await exchange(code), await refresh(a.refresh_token)]) {
      expect(r.status).toBe(503)
      expect(await r.json()).toMatchObject({ error: 'temporarily_unavailable' })
    }
    expect((await visit('/.well-known/oauth-authorization-server')).status).toBe(200)
    expect((await b(`/connections/${(await list())[0].id}`, { method: 'DELETE' })).status).toBe(200)
  })

  it('back on: the same connection works', async () => {
    const a = await connect()
    await turn(false)
    expect((await refresh(a.refresh_token)).status).toBe(503)
    await turn(true)
    await tokens(await refresh(a.refresh_token))
  })
})

describe('pruning', () => {
  it('drops ended requests, expired tokens, long-dead connections and unused clients, and nothing live', async () => {
    const x = await connect()
    pass(60 * MINUTE + 1)
    await pruneMcp(db())
    expect([count('oauth_requests'), count('mcp_tokens'), count('mcp_grants'), count('oauth_clients')]).toEqual([1, 1, 1, 1])
    pass(2 * DAY)
    await pruneMcp(db())
    await pruneMcp(db())
    expect([count('oauth_requests'), count('mcp_tokens'), count('mcp_grants'), count('oauth_clients')]).toEqual([0, 1, 1, 0])
    await tokens(await refresh(x.refresh_token))
    await b(`/connections/${(await list())[0].id}`, { method: 'DELETE' })
    await pruneMcp(db())
    expect(await list()).toHaveLength(1)
    pass(ENDED_TTL + 1)
    await pruneMcp(db())
    expect(count('mcp_grants')).toBe(0)
  })
})
