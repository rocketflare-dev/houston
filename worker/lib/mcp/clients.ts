// OAuth clients, identified by a metadata document: a client's client_id is an https URL, and the JSON there says what
// it is called and where it may be redirected. There is no registration.
// The URL is chosen by whoever opens /oauth/authorize, so the fetch is guarded: https on the default port, public host
// names only, no redirects (a public URL could send us to a private one), 10 s, 5 KB counted as it streams, a JSON
// type, and a client_id equal to the URL. A name that resolves to a private address isn't caught here: a Worker can't
// look it up, and its fetch doesn't reach private networks.
import { z } from 'zod'

export const MAX_DOCUMENT = 5 * 1024
export const DOCUMENT_TIMEOUT = 10_000
/** A cached document is read again after this. */
export const CLIENT_TTL = 86_400_000
const MAX_URL = 2048
const MAX_NAME = 100

export type Client = { clientId: string; name: string; redirectUris: string[]; fetchedAt: number }

/** Shown on our own page, never redirected. `reason` is for the log only. */
export class ClientError extends Error {
  description: string
  reason?: string
  constructor(description: string, reason?: string) {
    super(reason ?? description)
    this.description = description
    this.reason = reason
  }
}

/** One sentence whatever went wrong: a page that told a 404 from a timeout would report on whatever the URL reaches. */
export const UNUSABLE = 'The app’s client metadata document could not be used.'
export const REDIRECT_NOT_REGISTERED = 'The app asked to return to an address (redirect_uri) that its metadata document doesn’t list.'
const unusable = (reason: string) => new ClientError(UNUSABLE, reason)

const PRIVATE_SUFFIXES = ['.local', '.internal', '.localhost', '.localdomain', '.home.arpa']

/** A name on the internet: no IP literal in any form, no single label, no localhost or private suffix. */
export function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (!host || host.startsWith('[') || host.includes(':')) return false
  // all numeric or hex labels (127.0.0.1, 0x7f.1, 2130706433) are an address
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+))*$/.test(host)) return false
  if (!host.includes('.')) return false
  return !PRIVATE_SUFFIXES.some((s) => host.endsWith(s))
}

const parseUrl = (v: string): URL | null => {
  try {
    return new URL(v)
  } catch {
    return null
  }
}

/** The client_id as a URL this server will fetch, or null. It must be exactly what was sent, with a path. */
export function clientIdUrl(v: string | undefined): URL | null {
  if (!v || v.length > MAX_URL) return null
  const url = parseUrl(v)
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return null
  if (url.pathname === '/' || !isPublicHostname(url.hostname)) return null
  return url.toString() === v ? url : null
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** http on the user's own computer. */
export function isLoopback(uri: string): boolean {
  const url = parseUrl(uri)
  return url?.protocol === 'http:' && LOOPBACK.has(url.hostname)
}

/** What a document may register: https, or http on loopback; no fragment, no credentials. */
function registrable(uri: string): boolean {
  const url = parseUrl(uri)
  if (!url || url.hash || url.username || url.password) return false
  return url.protocol === 'https:' || isLoopback(uri)
}

/** Registered exactly, or a loopback address on any port (the client picks one as it starts) with the same rest. */
export function redirectAllowed(registered: readonly string[], uri: string | undefined): uri is string {
  if (!uri || uri.length > MAX_URL) return false
  if (registered.includes(uri)) return true
  if (!isLoopback(uri) || !registrable(uri)) return false
  const asked = new URL(uri)
  return registered.some((r) => {
    if (!isLoopback(r)) return false
    const u = new URL(r)
    return u.hostname === asked.hostname && u.pathname === asked.pathname && u.search === asked.search
  })
}

/** The body as text, or null past `max` bytes (the rest is never read). */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => {})
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
}

const documentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string().max(MAX_URL)).min(1).max(20),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).max(20).optional(),
  grant_types: z.array(z.string()).max(20).optional(),
  response_types: z.array(z.string()).max(20).optional(),
})
type ClientDocument = z.infer<typeof documentSchema>

/**
 * Whether it can use a token endpoint that authenticates nobody: its method is absent or `none`, or it prefers another
 * but also supports `none` (some hosted clients do; ours offers `none` alone, so they fall back to it).
 */
const isPublicClient = (d: ClientDocument) =>
  !d.token_endpoint_auth_method || d.token_endpoint_auth_method === 'none' || !!d.token_endpoint_auth_methods_supported?.includes('none')

/** The claimed name, without control characters or the marks that reorder text on screen. */
const cleanName = (v: string | undefined) => (v ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim().slice(0, MAX_NAME)

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>
const globalFetch: Fetcher = (url, init) => fetch(url, init)

/** Fetches and checks the document at `url`. Throws a ClientError. */
export async function fetchDocument(url: URL, fetcher: Fetcher = globalFetch): Promise<{ name: string; redirectUris: string[] }> {
  let res: Response
  let text: string | null
  try {
    res = await fetcher(url.toString(), { redirect: 'manual', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(DOCUMENT_TIMEOUT) })
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {})
      throw unusable(res.status >= 300 && res.status < 400 ? 'it redirects' : `it answered ${res.status}`)
    }
    if (!/^application\/([a-z0-9.+-]*\+)?json\s*(;|$)/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel().catch(() => {})
      throw unusable('its content type is not JSON')
    }
    text = await readCapped(res.body, MAX_DOCUMENT)
  } catch (e) {
    if (e instanceof ClientError) throw e
    throw unusable('the fetch failed or timed out')
  }
  if (text === null) throw unusable('it is too large')
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw unusable('it is not JSON')
  }
  const parsed = documentSchema.safeParse(json)
  if (!parsed.success) throw unusable('it is malformed')
  const doc = parsed.data
  if (doc.client_id !== url.toString()) throw unusable('it names a different client_id')
  if (!isPublicClient(doc)) throw unusable('the client needs a token endpoint that authenticates it')
  if (doc.grant_types && !doc.grant_types.includes('authorization_code')) throw unusable('it does not use authorization codes')
  if (doc.response_types && !doc.response_types.includes('code')) throw unusable('it does not use the code response type')
  if (!doc.redirect_uris.every(registrable)) throw unusable('it lists a redirect URI that is not allowed')
  return { name: cleanName(doc.client_name) || url.hostname, redirectUris: doc.redirect_uris }
}

/**
 * The client behind `clientId`, allowed to return to `redirectUri`: cached for a day, then fetched again (a failed
 * fetch fails; an old copy never stands in). Nothing is cached for a redirect the document doesn't list.
 */
export async function resolveClient(db: D1Database, clientId: string | undefined, redirectUri: string | undefined, now = Date.now(), fetcher?: Fetcher): Promise<Client> {
  const url = clientIdUrl(clientId)
  if (!url) throw new ClientError('The app’s client_id must be the https URL of its client metadata document, on a public host.')
  const id = url.toString()
  const row = await db.prepare('SELECT name, redirect_uris, fetched_at FROM oauth_clients WHERE client_id = ?').bind(id).first<{ name: string; redirect_uris: string; fetched_at: number }>()
  let client: Client
  const cached = !!row && now - row.fetched_at < CLIENT_TTL
  if (cached) client = { clientId: id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[], fetchedAt: row.fetched_at }
  else client = { clientId: id, ...(await fetchDocument(url, fetcher)), fetchedAt: now }
  if (!redirectAllowed(client.redirectUris, redirectUri)) throw new ClientError(REDIRECT_NOT_REGISTERED)
  if (!cached)
    await db
      .prepare('INSERT INTO oauth_clients (client_id, name, redirect_uris, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT (client_id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at')
      .bind(id, client.name, JSON.stringify(client.redirectUris), now)
      .run()
  return client
}
