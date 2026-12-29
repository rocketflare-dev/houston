// The OAuth 2.1 server behind /mcp: authorization requests, the user's decision, and the token endpoint's two grants.
// The routes (worker/oauth.ts, worker/connections.ts) are thin; every rule is here (CLAUDE.md).
//
// D1 has no interactive transactions. A code and a refresh token are each claimed by a conditional UPDATE, in one batch
// with inserts that hold only if this claim won, so a crash can't leave a spent token without its successor and of two
// requests at once only one issues tokens.
import { MCP_SCOPES, type ConsentRequest, type McpScope } from '../../../shared/mcp'
import { b64url, randomToken, sha256Hex } from '../auth-utils'
import { ClientError, isLoopback, redirectAllowed, resolveClient, type Fetcher } from './clients'
import { seal, unseal } from './seal'
import { ACCESS_PREFIX, ACCESS_TTL, GRANT_MAX, LIVE, REFRESH_PREFIX, liveArgs, revokeGrant, scopesOf } from './store'

/** How long someone has to sign in and decide. */
export const REQUEST_TTL = 10 * 60_000
export const CODE_TTL = 60_000
/** A spent refresh token presented again this soon is a retry, not a theft. */
export const RETRY_GRACE = 30_000
/** Undecided requests at once, server-wide: authorize is public, so it can't fill the table. */
export const MAX_PENDING = 500

/** The server as a request saw it: its origin (the issuer) and its MCP URL. */
export type Server = { issuer: string; resource: string }

type Params = Record<string, string | undefined>

/** Query or form parameters. One sent twice is an error (RFC 6749 §3.1): it is left out, so its check fails. */
export function paramsOf(p: URLSearchParams): Params {
  const out: Params = {}
  for (const k of new Set(p.keys())) if (p.getAll(k).length === 1) out[k] = p.get(k)!
  return out
}

/** What the token endpoint answers as `{ error, error_description }`. */
export class OAuthError extends Error {
  code: string
  constructor(code: 'invalid_request' | 'invalid_grant' | 'invalid_scope' | 'invalid_target' | 'unsupported_grant_type', description: string) {
    super(description)
    this.code = code
  }
}

/** Back to the client, with `iss` (RFC 9207). */
function redirectTo(server: Server, uri: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(uri)
  for (const [k, v] of Object.entries({ ...params, iss: server.issuer })) if (v != null) url.searchParams.set(k, v)
  return url.toString()
}

/** Read when none are named; writing includes reading. null for a scope we don't have. */
export function parseScopes(v: string | null | undefined): McpScope[] | null {
  const asked = (v ?? '').split(/\s+/).filter(Boolean)
  if (!asked.every((s) => (MCP_SCOPES as readonly string[]).includes(s))) return null
  return asked.includes('mcp:write') ? ['mcp:read', 'mcp:write'] : ['mcp:read']
}

// --- authorize ---

export type Authorized =
  /** The client or its redirect can't be trusted: a page of ours, never a redirect. `reason` is for the log. */
  | { kind: 'page'; status: 400 | 503; description: string; reason?: string }
  | { kind: 'redirect'; location: string }
  | { kind: 'pending'; id: string }

/** `GET /oauth/authorize`: checks in the order that keeps us from redirecting anywhere unverified. */
export async function startAuthorization(db: D1Database, server: Server, q: Params, now = Date.now(), fetcher?: Fetcher): Promise<Authorized> {
  const pending = await db.prepare('SELECT COUNT(*) AS n FROM oauth_requests WHERE expires_at > ? AND code_hash IS NULL AND consumed_at IS NULL').bind(now).first<{ n: number }>()
  if ((pending?.n ?? 0) >= MAX_PENDING) return { kind: 'page', status: 503, description: 'Too many connections are waiting for approval. Try again in a few minutes.' }
  let client
  try {
    client = await resolveClient(db, q.client_id, q.redirect_uri, now, fetcher)
  } catch (e) {
    if (e instanceof ClientError) return { kind: 'page', status: 400, description: e.description, reason: e.reason }
    throw e
  }
  const uri = q.redirect_uri!
  // from here on the redirect is one the client registered, so errors go back to it
  const fail = (error: string, error_description: string): Authorized => ({ kind: 'redirect', location: redirectTo(server, uri, { error, error_description, state: q.state }) })
  if (q.state && q.state.length > 1024) return fail('invalid_request', 'state is too long')
  if (q.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code')
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? '')) return fail('invalid_request', 'PKCE is required: code_challenge with code_challenge_method S256')
  const scopes = parseScopes(q.scope)
  if (!scopes) return fail('invalid_scope', `scope may name only ${MCP_SCOPES.join(' and ')}`)
  if (q.resource !== server.resource) return fail('invalid_target', `resource must be ${server.resource}`)
  const id = crypto.randomUUID()
  await db
    .prepare('INSERT INTO oauth_requests (id, client_id, client_name, redirect_uri, scopes, resource, code_challenge, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, client.clientId, client.name, uri, scopes.join(' '), server.resource, q.code_challenge!, q.state ?? null, now, now + REQUEST_TTL)
    .run()
  return { kind: 'pending', id }
}

// --- consent ---

type RequestRow = {
  id: string
  client_id: string
  client_name: string
  redirect_uri: string
  scopes: string
  resource: string
  code_challenge: string
  state: string | null
  expires_at: number
  user_id: string | null
  grant_id: string | null
  code_expires_at: number | null
  consumed_at: number | null
}

const UNDECIDED = 'id = ? AND expires_at > ? AND code_hash IS NULL AND consumed_at IS NULL'

/** A request still waiting for a decision, or null: unknown, expired, decided, or its client no longer lists the redirect. */
async function undecided(db: D1Database, id: unknown, now: number): Promise<(RequestRow & { redirect_uris: string[] }) | null> {
  if (typeof id !== 'string') return null
  const r = await db.prepare(`SELECT * FROM oauth_requests WHERE ${UNDECIDED}`).bind(id, now).first<RequestRow>()
  if (!r) return null
  const c = await db.prepare('SELECT redirect_uris FROM oauth_clients WHERE client_id = ?').bind(r.client_id).first<{ redirect_uris: string }>()
  const redirect_uris = c ? (JSON.parse(c.redirect_uris) as string[]) : []
  return redirectAllowed(redirect_uris, r.redirect_uri) ? { ...r, redirect_uris } : null
}

export async function consentRequest(db: D1Database, id: unknown, now = Date.now()): Promise<ConsentRequest | null> {
  const r = await undecided(db, id, now)
  return (
    r && {
      id: r.id,
      clientName: r.client_name,
      clientHost: new URL(r.client_id).host,
      redirectHost: new URL(r.redirect_uri).host,
      loopbackOnly: r.redirect_uris.every(isLoopback),
      scopes: scopesOf(r.scopes),
    }
  )
}

/** The user's decision, once: where their browser goes next, or null when the request is gone. An approval binds to them. */
export async function decide(db: D1Database, server: Server, id: unknown, userId: string, approve: boolean, now = Date.now()): Promise<string | null> {
  const r = await undecided(db, id, now)
  if (!r) return null
  if (!approve) {
    const done = await db.prepare(`UPDATE oauth_requests SET consumed_at = ? WHERE ${UNDECIDED}`).bind(now, r.id, now).run()
    return done.meta.changes ? redirectTo(server, r.redirect_uri, { error: 'access_denied', error_description: 'The user declined', state: r.state }) : null
  }
  const code = randomToken()
  const done = await db
    .prepare(`UPDATE oauth_requests SET user_id = ?, grant_id = ?, code_hash = ?, code_expires_at = ? WHERE ${UNDECIDED}`)
    .bind(userId, crypto.randomUUID(), await sha256Hex(code), now + CODE_TTL, r.id, now)
    .run()
  return done.meta.changes ? redirectTo(server, r.redirect_uri, { code, state: r.state }) : null
}

// --- tokens ---

type Pair = { access: string; refresh: string; accessExpiresAt: number }
export type TokenAnswer = { accessToken: string; refreshToken: string; expiresIn: number; scopes: McpScope[] }

const newPair = (now: number, grantEnds: number): Pair => ({ access: ACCESS_PREFIX + randomToken(), refresh: REFRESH_PREFIX + randomToken(), accessExpiresAt: Math.min(now + ACCESS_TTL, grantEnds) })
const answer = (p: Pair, scopes: string, now: number): TokenAnswer => ({ accessToken: p.access, refreshToken: p.refresh, expiresIn: Math.floor((p.accessExpiresAt - now) / 1000), scopes: scopesOf(scopes) })

const ENDED = 'The connection has ended. Connect again.'

/** Inserts a pair if the claim (`won`, an EXISTS over ?8 and ?9) is ours and the connection is live in this statement. */
async function issue(db: D1Database, server: Server, grantId: string, pair: Pair, won: { sql: string; args: [string, string] }, now: number) {
  const sql = `INSERT INTO mcp_tokens (token_hash, grant_id, kind, created_at, expires_at)
    SELECT ?4, g.id, ?5, ?1, COALESCE(?6, g.expires_at) FROM mcp_grants g JOIN users u ON u.id = g.user_id
    WHERE g.id = ?7 AND ${LIVE} AND EXISTS (${won.sql})`
  const live = liveArgs(now, server.resource)
  return [
    db.prepare(sql).bind(...live, await sha256Hex(pair.access), 'access', pair.accessExpiresAt, grantId, ...won.args),
    db.prepare(sql).bind(...live, await sha256Hex(pair.refresh), 'refresh', null, grantId, ...won.args),
  ]
}

/** `grant_type=authorization_code`. */
export async function exchangeCode(db: D1Database, server: Server, form: Params, now = Date.now()): Promise<TokenAnswer> {
  const { code, code_verifier: verifier, client_id: clientId, redirect_uri: uri } = form
  if (!code || !verifier || !clientId || !uri) throw new OAuthError('invalid_request', 'code, code_verifier, client_id and redirect_uri are required')
  const r = await db.prepare('SELECT * FROM oauth_requests WHERE code_hash = ?').bind(await sha256Hex(code)).first<RequestRow>()
  if (!r) throw new OAuthError('invalid_grant', 'The authorization code is invalid')
  const grantId = r.grant_id!

  // a code presented twice was intercepted: whatever it made ends
  const reused = async () => {
    await revokeGrant(db, grantId, 'code_reused', now)
    return new OAuthError('invalid_grant', 'The authorization code was already used')
  }
  const claim = db.prepare('UPDATE oauth_requests SET consumed_at = ?, claim = ? WHERE id = ? AND consumed_at IS NULL')

  const wrong =
    r.code_expires_at! <= now
      ? new OAuthError('invalid_grant', 'The authorization code has expired')
      : r.client_id !== clientId || r.redirect_uri !== uri
        ? new OAuthError('invalid_grant', 'client_id or redirect_uri does not match the authorization request')
        : r.resource !== server.resource || (form.resource && form.resource !== r.resource)
          ? new OAuthError('invalid_target', 'resource does not match the authorization request')
          : (await challengeOf(verifier)) !== r.code_challenge
            ? new OAuthError('invalid_grant', 'code_verifier does not match the code_challenge')
            : null
  // spent all the same, so it can't be tried again with another verifier
  if (wrong) throw (await claim.bind(now, null, r.id).run()).meta.changes ? wrong : await reused()

  const ends = now + GRANT_MAX
  const pair = newPair(now, ends)
  const mine = crypto.randomUUID()
  const [claimed, granted] = await db.batch([
    claim.bind(now, mine, r.id),
    db
      .prepare(
        `INSERT INTO mcp_grants (id, user_id, client_id, client_name, scopes, resource, created_at, last_used_at, expires_at)
         SELECT r.grant_id, u.id, r.client_id, r.client_name, r.scopes, r.resource, ?1, ?1, ?2
         FROM oauth_requests r JOIN users u ON u.id = r.user_id AND u.disabled_at IS NULL WHERE r.id = ?3 AND r.claim = ?4`,
      )
      .bind(now, ends, r.id, mine),
    ...(await issue(db, server, grantId, pair, { sql: 'SELECT 1 FROM oauth_requests WHERE id = ?8 AND claim = ?9', args: [r.id, mine] }, now)),
  ])
  if (!claimed.meta.changes) throw await reused()
  if (!granted.meta.changes) throw new OAuthError('invalid_grant', ENDED) // disabled since they approved
  return answer(pair, r.scopes, now)
}

async function challengeOf(verifier: string): Promise<string | null> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return null
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
}

type RefreshRow = { grant_id: string; expires_at: number; used_at: number | null; successor_sealed: string | null; client_id: string; scopes: string; resource: string; grant_expires_at: number }

const refreshRow = (db: D1Database, hash: string) =>
  db
    .prepare(
      `SELECT t.grant_id, t.expires_at, t.used_at, t.successor_sealed, g.client_id, g.scopes, g.resource, g.expires_at AS grant_expires_at
       FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'refresh'`,
    )
    .bind(hash)
    .first<RefreshRow>()

/** `grant_type=refresh_token`: a new pair for the spent token, the same one again for a prompt retry, or the end of the connection. */
export async function refreshTokens(db: D1Database, server: Server, form: Params, now = Date.now()): Promise<TokenAnswer> {
  const { refresh_token: presented, client_id: clientId } = form
  if (!presented || !clientId) throw new OAuthError('invalid_request', 'refresh_token and client_id are required')
  const hash = await sha256Hex(presented)
  const t = await refreshRow(db, hash)
  if (!t) throw new OAuthError('invalid_grant', 'The refresh token is invalid')
  if (t.client_id !== clientId) throw new OAuthError('invalid_grant', 'The refresh token was issued to another client')
  if (form.resource && form.resource !== t.resource) throw new OAuthError('invalid_target', 'resource does not match the connection')
  const asked = form.scope ? parseScopes(form.scope) : []
  if (!asked || !asked.every((s) => scopesOf(t.scopes).includes(s))) throw new OAuthError('invalid_scope', 'A refresh can’t widen the scopes. Connect again.')
  if (t.used_at !== null) return retryOrReuse(db, server, presented, t, now)

  const pair = newPair(now, t.grant_expires_at)
  const sealed = await seal(presented, pair) // unique, so it also says whose claim won
  const won = 'SELECT 1 FROM mcp_tokens WHERE token_hash = ?8 AND successor_sealed = ?9'
  const [claimed] = await db.batch([
    db
      .prepare(
        `UPDATE mcp_tokens SET used_at = ?1, successor_sealed = ?4 WHERE token_hash = ?5 AND used_at IS NULL
         AND EXISTS (SELECT 1 FROM mcp_grants g JOIN users u ON u.id = g.user_id WHERE g.id = mcp_tokens.grant_id AND ${LIVE})`,
      )
      .bind(...liveArgs(now, server.resource), sealed, hash),
    ...(await issue(db, server, t.grant_id, pair, { sql: won, args: [hash, sealed] }, now)),
    db.prepare('UPDATE mcp_grants SET last_used_at = MAX(last_used_at, ?1) WHERE id = ?2 AND EXISTS (SELECT 1 FROM mcp_tokens WHERE token_hash = ?3 AND successor_sealed = ?4)').bind(now, t.grant_id, hash, sealed),
    // what older refreshes sealed is past any retry
    db.prepare('UPDATE mcp_tokens SET successor_sealed = NULL WHERE grant_id = ? AND used_at < ? AND successor_sealed IS NOT NULL').bind(t.grant_id, now - RETRY_GRACE),
  ])
  if (claimed.meta.changes) return answer(pair, t.scopes, now)
  // not live any more, or another request spent it since it was read
  const again = await refreshRow(db, hash)
  if (!again || again.used_at === null) throw new OAuthError('invalid_grant', ENDED)
  return retryOrReuse(db, server, presented, again, now)
}

/** A spent refresh token again: the same pair while that is a plausible retry, else it leaked and the connection ends. */
async function retryOrReuse(db: D1Database, server: Server, presented: string, t: RefreshRow, now: number): Promise<TokenAnswer> {
  const pair = now - t.used_at! <= RETRY_GRACE && t.successor_sealed ? await unseal<Pair>(presented, t.successor_sealed) : null
  if (pair && pair.accessExpiresAt > now) {
    const next = await db
      .prepare(`SELECT t.used_at FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.user_id WHERE t.token_hash = ?4 AND ${LIVE}`)
      .bind(...liveArgs(now, server.resource), await sha256Hex(pair.refresh))
      .first<{ used_at: number | null }>()
    if (next && next.used_at === null) return answer(pair, t.scopes, now)
  }
  await revokeGrant(db, t.grant_id, 'refresh_reused', now)
  throw new OAuthError('invalid_grant', 'The refresh token was already used, so the connection has been ended. Connect again.')
}

/**
 * RFC 7009: a refresh token ends its connection, an access token only itself. An unknown token, or another client's,
 * is ignored without saying so.
 */
export async function revokeToken(db: D1Database, form: Params, now = Date.now()): Promise<void> {
  if (!form.token) return
  const hash = await sha256Hex(form.token)
  const t = await db.prepare('SELECT t.kind, t.grant_id, g.client_id FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id WHERE t.token_hash = ?').bind(hash).first<{ kind: string; grant_id: string; client_id: string }>()
  if (!t || (form.client_id && form.client_id !== t.client_id)) return
  if (t.kind === 'refresh') await revokeGrant(db, t.grant_id, 'client', now)
  else await db.prepare('DELETE FROM mcp_tokens WHERE token_hash = ?').bind(hash).run()
}
