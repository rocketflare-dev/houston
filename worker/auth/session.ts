import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Context, MiddlewareHandler } from 'hono'
import type { User } from '../../shared/types'
import { randomToken, sha256Hex } from '../lib/auth-utils'

export type AppEnv = { Bindings: Env; Variables: { user: User } }

export const COOKIE = 'hs_session'
const DAY = 24 * 60 * 60 * 1000
const TTL = 30 * DAY
const RENEW_BELOW = 7 * DAY
/** last_seen_at is written at most this often. */
const SEEN_EVERY = 5 * 60 * 1000

export const isHttps = (c: Context) => new URL(c.req.url).protocol === 'https:'

function writeCookie(c: Context, token: string, expiresAt: number) {
  setCookie(c, COOKIE, token, { httpOnly: true, secure: isHttps(c), sameSite: 'Lax', path: '/', expires: new Date(expiresAt) })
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

/** Validates the cookie (disabled users have none left, but are excluded anyway), slides expiry near the end. */
export async function currentUser<E extends { Bindings: Env }>(c: Context<E>): Promise<User | null> {
  const token = getCookie(c, COOKIE)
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
  return { id: r.id, email: r.email, isAdmin: !!r.is_admin }
}

export async function destroySession<E extends { Bindings: Env }>(c: Context<E>) {
  const token = getCookie(c, COOKIE)
  if (token) await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256Hex(token)).run()
  deleteCookie(c, COOKIE, { path: '/', secure: isHttps(c), httpOnly: true, sameSite: 'Lax' })
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await currentUser(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  c.set('user', user)
  await next()
}

// non-admins get the same 404 as an unknown route, so admin routes stay hidden
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user').isAdmin) return c.json({ error: 'not_found' }, 404)
  await next()
}
