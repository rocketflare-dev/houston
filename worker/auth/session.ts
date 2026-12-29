import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Context, MiddlewareHandler } from 'hono'
import type { User } from '../../shared/types'
import { isDevMode, randomToken, sha256Hex } from '../lib/auth-utils'
import { revokeToken, userForToken } from '../lib/cli-tokens'

/** How the request signed in: the cookie (hash = the session id), a CLI token (hash = its token_hash), or as the user of
 *  an MCP connection, whose tools call the API in process. */
export type Auth = { via: 'session'; hash: string } | { via: 'token'; hash: string; tokenId: string } | { via: 'mcp' }

/** The requests the MCP server made itself, and who they act as. By identity: a request that came in over the network
 *  is never in here, whatever it says. */
const mcpRequests = new WeakMap<Request, User>()
/** Only for a request of our own making, once the caller is known (worker/lib/mcp/api.ts). */
export function asMcp(req: Request, user: User): Request {
  mcpRequests.set(req, user)
  return req
}

export type AppEnv = { Bindings: Env; Variables: { user: User; auth: Auth } }

/** `__Host-`: Secure, Path=/ and no Domain, enforced by the browser. Dev on http://localhost keeps the plain name
 *  (Safari won't set a Secure cookie over http, so neither would the prefix). */
export const COOKIE = '__Host-hs_session'
export const DEV_COOKIE = 'hs_session'
export const cookieName = (env: Env) => (isDevMode(env.APP_URL) ? DEV_COOKIE : COOKIE)
const DAY = 24 * 60 * 60 * 1000
const TTL = 30 * DAY
const RENEW_BELOW = 7 * DAY
/** last_seen_at is written at most this often. */
const SEEN_EVERY = 5 * 60 * 1000

export const isHttps = (c: Context) => new URL(c.req.url).protocol === 'https:'

/** Secure always outside dev (the prefix needs it); in dev only on https. */
const secure = <E extends { Bindings: Env }>(c: Context<E>) => !isDevMode(c.env.APP_URL) || isHttps(c)

function writeCookie<E extends { Bindings: Env }>(c: Context<E>, token: string, expiresAt: number) {
  setCookie(c, cookieName(c.env), token, { httpOnly: true, secure: secure(c), sameSite: 'Lax', path: '/', expires: new Date(expiresAt) })
}

export async function createSession<E extends { Bindings: Env }>(c: Context<E>, userId: string) {
  const token = randomToken()
  const now = Date.now()
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(token), userId, now + TTL, now),
    c.env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(now, userId),
  ])
  writeCookie(c, token, now + TTL)
}

/**
 * `Authorization: Bearer <token>`, or null when there's no such header. A request that carries one is authenticated by
 * it alone (never the cookie), which is why it may skip the cross-origin write check: a browser page can't add the
 * header to a cross-site request without a CORS preflight, which this API never answers.
 */
export function bearer(c: Context): string | null {
  const h = c.req.header('authorization')
  if (!h) return null
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h)
  return m ? m[1] : ''
}

/** The signed-in user and how: an MCP tool's own call, else a Bearer CLI token if the request has one, else the cookie. */
export async function authenticate<E extends { Bindings: Env }>(c: Context<E>): Promise<{ user: User; auth: Auth } | null> {
  const mcp = mcpRequests.get(c.req.raw)
  if (mcp) return { user: mcp, auth: { via: 'mcp' } }
  const raw = bearer(c)
  if (raw !== null) {
    const t = await userForToken(c.env.DB, raw)
    return t && { user: t.user, auth: { via: 'token', hash: t.tokenHash, tokenId: t.tokenId } }
  }
  const s = await sessionUser(c)
  return s && { user: s.user, auth: { via: 'session', hash: s.hash } }
}

export const currentUser = async <E extends { Bindings: Env }>(c: Context<E>): Promise<User | null> => (await authenticate(c))?.user ?? null

/** Validates the cookie (disabled users have none left, but are excluded anyway), slides expiry near the end. */
async function sessionUser<E extends { Bindings: Env }>(c: Context<E>): Promise<{ user: User; hash: string } | null> {
  const token = getCookie(c, cookieName(c.env))
  if (!token || token.length > 100) return null
  const id = await sha256Hex(token)
  const r = await c.env.DB.prepare(
    `SELECT s.expires_at, u.id, u.email, u.is_admin, u.last_seen_at
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND u.disabled_at IS NULL`,
  )
    .bind(id)
    .first<{ expires_at: number; id: string; email: string; is_admin: number; last_seen_at: number | null }>()
  if (!r) return null
  const now = Date.now()
  if (r.expires_at <= now) {
    await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run()
    return null
  }
  if (r.expires_at - now < RENEW_BELOW) {
    await c.env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').bind(now + TTL, id).run()
    writeCookie(c, token, now + TTL)
  }
  if (!r.last_seen_at || r.last_seen_at < now - SEEN_EVERY) await c.env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(now, r.id).run()
  return { user: { id: r.id, email: r.email, isAdmin: !!r.is_admin }, hash: id }
}

/** Signs out: a Bearer request revokes its CLI token; otherwise the cookie's session goes. */
export async function destroySession<E extends { Bindings: Env }>(c: Context<E>) {
  if (bearer(c) !== null) {
    const a = await authenticate(c)
    if (a?.auth.via === 'token') await revokeToken(c.env.DB, a.user.id, a.auth.tokenId)
    return
  }
  const name = cookieName(c.env)
  const token = getCookie(c, name)
  if (token) await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256Hex(token)).run()
  deleteCookie(c, name, { path: '/', secure: secure(c), httpOnly: true, sameSite: 'Lax' })
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const a = await authenticate(c)
  if (!a) return c.json({ error: 'unauthorized' }, 401)
  c.set('user', a.user)
  c.set('auth', a.auth)
  await next()
}

// non-admins get the same 404 as an unknown route, so admin routes stay hidden
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user').isAdmin) return c.json({ error: 'not_found' }, 404)
  await next()
}
