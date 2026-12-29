import { describe, expect, it } from 'vitest'
import { d1, migratedDb } from '../test-d1'
import { ClientError, CLIENT_TTL, clientIdUrl, fetchDocument, isPublicHostname, MAX_DOCUMENT, redirectAllowed, REDIRECT_NOT_REGISTERED, resolveClient, UNUSABLE, type Fetcher } from './clients'

const ID = 'https://app.example.com/oauth/client.json'
const BACK = 'https://app.example.com/callback'
const doc = (over: Record<string, unknown> = {}) => ({ client_id: ID, client_name: 'An app', redirect_uris: [BACK], ...over })
const answers = (body: unknown, init?: ResponseInit): Fetcher => async () => Response.json(body, init)
const refusal = async (f: Fetcher) => {
  const e = await fetchDocument(new URL(ID), f).then(() => null, (x: unknown) => x)
  expect(e).toBeInstanceOf(ClientError)
  return e as ClientError
}

describe('client_id', () => {
  it('names a public host', () => {
    for (const h of ['app.example.com', 'example.co.uk', '1password.example']) expect(isPublicHostname(h), h).toBe(true)
    for (const h of ['localhost', 'localhost.', 'intranet', '127.0.0.1', '10.0.0.1', '169.254.169.254', '0x7f.1', '2130706433', '[::1]', '::1', 'db.internal', 'printer.local', 'a.localhost', 'nas.home.arpa', '']) expect(isPublicHostname(h), h).toBe(false)
  })

  it('is an https URL on the default port with a path, exactly as sent', () => {
    expect(clientIdUrl(ID)?.href).toBe(ID)
    for (const v of [undefined, '', 'an-app', 'http://app.example.com/c.json', 'https://app.example.com', 'https://app.example.com/', 'https://app.example.com:8443/c.json', 'https://u:p@app.example.com/c.json', `${ID}#x`, 'https://APP.example.com/c.json', 'https://app.example.com/a/../c.json', 'https://127.0.0.1/c.json', 'https://2130706433/c.json', `https://app.example.com/${'a'.repeat(2048)}`]) expect(clientIdUrl(v), v).toBeNull()
  })
})

describe('the document', () => {
  it('is fetched without following redirects, and read', async () => {
    let init: RequestInit | undefined
    const r = await fetchDocument(new URL(ID), async (_u, i) => ((init = i), Response.json(doc())))
    expect(r).toEqual({ name: 'An app', redirectUris: [BACK] })
    expect(init?.redirect).toBe('manual')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('is refused in the same words whatever is wrong, the cause apart', async () => {
    const cases: Fetcher[] = [
      async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/' } }),
      answers(doc(), { status: 404 }),
      async () => new Response(JSON.stringify(doc()), { headers: { 'content-type': 'text/html' } }),
      async () => new Response(JSON.stringify(doc()), { headers: { 'content-type': 'application/jsonp' } }),
      async () => new Response('{', { headers: { 'content-type': 'application/json' } }),
      answers(doc({ client_id: 'https://other.example.com/c.json' })),
      answers(doc({ redirect_uris: [] })),
      answers(doc({ redirect_uris: ['http://app.example.com/cb'] })),
      answers(doc({ redirect_uris: ['javascript:alert(1)'] })),
      answers(doc({ redirect_uris: ['https://u:p@app.example.com/cb'] })),
      answers(doc({ token_endpoint_auth_method: 'private_key_jwt' })),
      answers(doc({ grant_types: ['client_credentials'] })),
      answers(doc({ response_types: ['token'] })),
      async () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      // the body fails half way
      async () => new Response(new ReadableStream({ pull: (c) => c.error(new Error('reset')) }), { headers: { 'content-type': 'application/json' } }),
    ]
    const reasons = new Set<string>()
    for (const f of cases) {
      const e = await refusal(f)
      expect(e.description).toBe(UNUSABLE)
      reasons.add(e.reason!)
    }
    expect(reasons.size).toBeGreaterThan(8)
  })

  it('is read up to the cap and no further', async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => (pulled++, c.enqueue(new Uint8Array(1024))) })
    expect((await refusal(async () => new Response(endless, { headers: { 'content-type': 'application/json' } }))).description).toBe(UNUSABLE)
    expect(pulled).toBeLessThan(MAX_DOCUMENT / 1024 + 5)
  })

  it('may prefer another method if it also supports none', async () => {
    await expect(fetchDocument(new URL(ID), answers(doc({ token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'] })))).resolves.toBeTruthy()
  })

  it('names the client by its host without a usable name, and never with marks that reorder text', async () => {
    expect((await fetchDocument(new URL(ID), answers(doc({ client_name: '\u202e ' })))).name).toBe('app.example.com')
    expect((await fetchDocument(new URL(ID), answers(doc({ client_name: 'a\u202eb\nc' })))).name).toBe('abc')
  })
})

describe('redirect_uri', () => {
  it('is one that is registered, exactly', () => {
    expect(redirectAllowed([BACK], BACK)).toBe(true)
    for (const u of [undefined, '', `${BACK}/`, `${BACK}?x=1`, 'https://app.example.com:444/callback', 'https://evil.example/callback']) expect(redirectAllowed([BACK], u), u).toBe(false)
  })

  it('on loopback may use any port, with the same host, path and query', () => {
    const reg = ['http://127.0.0.1/cb', 'http://localhost:1234/cb?a=1']
    expect(redirectAllowed(reg, 'http://127.0.0.1:53682/cb')).toBe(true)
    expect(redirectAllowed(reg, 'http://localhost:9/cb?a=1')).toBe(true)
    for (const u of ['http://127.0.0.1:1/other', 'http://localhost:1/cb', 'https://127.0.0.1:1/cb', 'http://[::1]:1/cb', 'http://127.0.0.1:1/cb#x', 'http://u@127.0.0.1:1/cb', 'http://127.0.0.1.evil.example:1/cb']) expect(redirectAllowed(reg, u), u).toBe(false)
  })
})

describe('the cache', () => {
  it('serves a document for a day, then fetches again, and never falls back to an old copy', async () => {
    const sqlite = migratedDb()
    const db = d1(sqlite) as unknown as D1Database
    let calls = 0
    const ok: Fetcher = async () => (calls++, Response.json(doc()))
    await resolveClient(db, ID, BACK, 1000, ok)
    expect(await resolveClient(db, ID, BACK, 1000 + CLIENT_TTL - 1, ok)).toMatchObject({ clientId: ID, name: 'An app' })
    expect(calls).toBe(1)
    await expect(resolveClient(db, ID, BACK, 1000 + CLIENT_TTL, answers({}, { status: 500 }))).rejects.toThrow(ClientError)
    await resolveClient(db, ID, BACK, 1000 + CLIENT_TTL, ok)
    expect(calls).toBe(2)
  })

  it('keeps nothing for a redirect the document does not list', async () => {
    const sqlite = migratedDb()
    await expect(resolveClient(d1(sqlite) as unknown as D1Database, ID, 'https://evil.example/', 1, answers(doc()))).rejects.toMatchObject({ description: REDIRECT_NOT_REGISTERED })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get()).toEqual({ n: 0 })
  })
})
