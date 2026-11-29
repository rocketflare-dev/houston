import { normalizeEmail, randomToken, safeReturnTo, sha256Hex } from './auth-utils'

export const LINK_TTL = 15 * 60 * 1000
/** A second request for the same address within this is silently not sent (same reply either way). */
export const LINK_COOLDOWN = 60 * 1000
const DAY = 24 * 60 * 60 * 1000

export const BOOTSTRAP_KEY = 'admin_bootstrapped_at'

/**
 * The first time only: makes `adminEmail` an admin (creating the user if needed) and records that it happened.
 * After that ADMIN_EMAIL means nothing. One transaction, so two racing requests can't both bootstrap.
 * A disabled account stays disabled.
 */
export async function bootstrapAdmin(db: D1Database, adminEmail: string | undefined, now = Date.now()) {
  if (!adminEmail?.trim()) return
  const email = normalizeEmail(adminEmail)
  await db.batch([
    db
      .prepare(
        `INSERT INTO users (id, email, is_admin, created_at)
         SELECT ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM app_state WHERE key = ?)
         ON CONFLICT (email) DO UPDATE SET is_admin = 1`,
      )
      .bind(crypto.randomUUID(), email, now, BOOTSTRAP_KEY),
    db.prepare('INSERT OR IGNORE INTO app_state (key, value) VALUES (?, ?)').bind(BOOTSTRAP_KEY, String(now)),
  ])
}

/**
 * The id of the enabled user with this address, or null. Every sign-in method asks this: if the address is
 * `adminEmail` it is bootstrapped first (once ever, bootstrapAdmin).
 */
export async function enabledUserId(db: D1Database, email: string, adminEmail?: string, now = Date.now()): Promise<string | null> {
  const e = normalizeEmail(email)
  if (adminEmail && normalizeEmail(adminEmail) === e) await bootstrapAdmin(db, adminEmail, now)
  const user = await db.prepare('SELECT id FROM users WHERE email = ? AND disabled_at IS NULL').bind(e).first<{ id: string }>()
  return user?.id ?? null
}

/**
 * A single-use sign-in token for an existing, enabled user; null for anyone else (or within the cooldown), so the
 * caller can give every address the same reply. `adminEmail` is bootstrapped first (once ever).
 */
export async function issueLink(
  db: D1Database,
  opts: { email: string; returnTo?: string | null; adminEmail?: string; now?: number; cooldown?: boolean },
): Promise<string | null> {
  const now = opts.now ?? Date.now()
  const email = normalizeEmail(opts.email)
  if (!(await enabledUserId(db, email, opts.adminEmail, now))) return null
  if (opts.cooldown !== false) {
    const recent = await db.prepare('SELECT 1 FROM magic_links WHERE email = ? AND created_at > ? LIMIT 1').bind(email, now - LINK_COOLDOWN).first()
    if (recent) return null
  }
  const token = randomToken()
  await db
    .prepare('INSERT INTO magic_links (token_hash, email, return_to, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256Hex(token), email, safeReturnTo(opts.returnTo), now + LINK_TTL, now)
    .run()
  return token
}

export type Redeemed = { userId: string; returnTo: string }
export type RedeemError = 'invalid' | 'used' | 'expired'

/** Uses up a token once; the user must still exist and be enabled. */
export async function redeemLink(db: D1Database, token: unknown, now = Date.now()): Promise<Redeemed | RedeemError> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return 'invalid'
  const hash = await sha256Hex(token)
  const row = await db
    .prepare('SELECT email, return_to, expires_at, used_at FROM magic_links WHERE token_hash = ?')
    .bind(hash)
    .first<{ email: string; return_to: string | null; expires_at: number; used_at: number | null }>()
  if (!row) return 'invalid'
  if (row.used_at) return 'used'
  if (row.expires_at <= now) return 'expired'
  const res = await db.prepare('UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(now, hash).run()
  if (!res.meta.changes) return 'used'
  const user = await db.prepare('SELECT id FROM users WHERE email = ? AND disabled_at IS NULL').bind(row.email).first<{ id: string }>()
  if (!user) return 'invalid'
  return { userId: user.id, returnTo: safeReturnTo(row.return_to) }
}

/** Links that expired over a day ago. */
export const pruneLinks = (db: D1Database, now = Date.now()) => db.prepare('DELETE FROM magic_links WHERE expires_at < ?').bind(now - DAY).run()
