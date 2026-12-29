import type { AdminUser } from '../../shared/types'
import { normalizeEmail } from './auth-utils'
import { BOOTSTRAP_KEY, bootstrapAdmin } from './magic-links'
import { endConnections } from './mcp/store'

type Row = { id: string; email: string; is_admin: number; disabled_at: number | null; created_at: number; last_seen_at: number | null }

const toAdminUser = (r: Row): AdminUser => ({
  id: r.id,
  email: r.email,
  isAdmin: !!r.is_admin,
  disabledAt: r.disabled_at,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
})

const COLS = 'id, email, is_admin, disabled_at, created_at, last_seen_at'

/** Refusals: the user doesn't exist, or the change would leave no enabled admin. */
export type UserError = 'not_found' | 'last_admin'

export async function listUsers(db: D1Database): Promise<AdminUser[]> {
  const { results } = await db.prepare(`SELECT ${COLS} FROM users ORDER BY created_at, email`).all<Row>()
  return results.map(toAdminUser)
}

export async function getUser(db: D1Database, id: string): Promise<AdminUser | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM users WHERE id = ?`).bind(id).first<Row>()
  return r ? toAdminUser(r) : null
}

/** Creates the user if the address is new; `created` says which. */
export async function inviteUser(db: D1Database, email: string, isAdmin = false, now = Date.now()): Promise<{ user: AdminUser; created: boolean }> {
  const e = normalizeEmail(email)
  const res = await db
    .prepare('INSERT OR IGNORE INTO users (id, email, is_admin, created_at) VALUES (?, ?, ?, ?)')
    .bind(crypto.randomUUID(), e, isAdmin ? 1 : 0, now)
    .run()
  const r = (await db.prepare(`SELECT ${COLS} FROM users WHERE email = ?`).bind(e).first<Row>())!
  return { user: toAdminUser(r), created: res.meta.changes > 0 }
}

/** Whether removing `id`'s admin rights (demote, disable, delete) leaves at least one enabled admin. */
async function othersAdmin(db: D1Database, id: string): Promise<boolean> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled_at IS NULL AND id != ?').bind(id).first<{ n: number }>()
  return (r?.n ?? 0) > 0
}

/** Guard for changes that take an enabled admin away. */
async function guard(db: D1Database, id: string): Promise<AdminUser | UserError> {
  const u = await getUser(db, id)
  if (!u) return 'not_found'
  if (u.isAdmin && !u.disabledAt && !(await othersAdmin(db, id))) return 'last_admin'
  return u
}

export async function setAdmin(db: D1Database, id: string, isAdmin: boolean): Promise<AdminUser | UserError> {
  const u = isAdmin ? await getUser(db, id) : await guard(db, id)
  if (!u) return 'not_found'
  if (typeof u === 'string') return u
  await db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').bind(isAdmin ? 1 : 0, id).run()
  return (await getUser(db, id))!
}

/** Disabled users can't sign in; their sessions, unused links and pending CLI logins go, and their CLI tokens and connected apps are revoked. */
export async function disableUser(db: D1Database, id: string, now = Date.now()): Promise<AdminUser | UserError> {
  const u = await guard(db, id)
  if (typeof u === 'string') return u
  await db.batch([
    db.prepare('UPDATE users SET disabled_at = COALESCE(disabled_at, ?) WHERE id = ?').bind(now, id),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
    db.prepare('DELETE FROM magic_links WHERE email = ?').bind(u.email),
    db.prepare('UPDATE cli_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now, id),
    db.prepare('DELETE FROM cli_logins WHERE user_id = ?').bind(id),
    ...endConnections(db, id, now),
  ])
  return (await getUser(db, id))!
}

export async function enableUser(db: D1Database, id: string): Promise<AdminUser | UserError> {
  const u = await getUser(db, id)
  if (!u) return 'not_found'
  await db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(id).run()
  return (await getUser(db, id))!
}

export async function deleteUser(db: D1Database, id: string): Promise<true | UserError> {
  const u = await guard(db, id)
  if (typeof u === 'string') return u
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
    db.prepare('DELETE FROM magic_links WHERE email = ?').bind(u.email),
    db.prepare('DELETE FROM cli_tokens WHERE user_id = ?').bind(id),
    db.prepare('DELETE FROM cli_logins WHERE user_id = ?').bind(id),
    ...endConnections(db, id, Date.now()),
    db.prepare('DELETE FROM mcp_grants WHERE user_id = ?').bind(id),
    db.prepare('DELETE FROM users WHERE id = ?').bind(id),
  ])
  return true
}

/** Who the dev-only Admin login signs in as when there is no admin yet and no ADMIN_EMAIL. */
export const DEV_ADMIN_EMAIL = 'admin@example.com'

/**
 * Dev only (the caller checks): the enabled `adminEmail` admin (bootstrapped as magic links would), else the first
 * enabled admin, else `adminEmail` (or DEV_ADMIN_EMAIL) made an enabled admin, recorded as the bootstrap.
 */
export async function devAdminId(db: D1Database, adminEmail?: string, now = Date.now()): Promise<string> {
  const email = adminEmail?.trim() ? normalizeEmail(adminEmail) : null
  if (email) {
    await bootstrapAdmin(db, email, now)
    const r = await db.prepare('SELECT id FROM users WHERE email = ? AND is_admin = 1 AND disabled_at IS NULL').bind(email).first<{ id: string }>()
    if (r) return r.id
  }
  const first = await db.prepare('SELECT id FROM users WHERE is_admin = 1 AND disabled_at IS NULL ORDER BY created_at, email LIMIT 1').first<{ id: string }>()
  if (first) return first.id
  const e = email ?? DEV_ADMIN_EMAIL
  await db.batch([
    db
      .prepare('INSERT INTO users (id, email, is_admin, created_at) VALUES (?, ?, 1, ?) ON CONFLICT (email) DO UPDATE SET is_admin = 1, disabled_at = NULL')
      .bind(crypto.randomUUID(), e, now),
    db.prepare('INSERT OR IGNORE INTO app_state (key, value) VALUES (?, ?)').bind(BOOTSTRAP_KEY, String(now)),
  ])
  return (await db.prepare('SELECT id FROM users WHERE email = ?').bind(e).first<{ id: string }>())!.id
}
