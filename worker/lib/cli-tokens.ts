// Command-line sign-in (device code) and the tokens it mints. The CLI starts a login and polls with a secret device
// code; a signed-in user confirms the user code shown on both sides; the next poll collects a `hsc_` token, once.
import type { CliToken, User } from '../../shared/types'
import { randomToken, sha256Hex } from './auth-utils'

/** Raw tokens: `hsc_` + 43 base64url chars (ingest keys are `hs_`). */
export const TOKEN_PREFIX = 'hsc_'
export const TOKEN_RE = /^hsc_[A-Za-z0-9_-]{43}$/
/** Device codes the CLI polls with: never shown, stored hashed. */
const DEVICE_RE = /^[A-Za-z0-9_-]{43}$/
/** How much of a token is kept in the clear, so people can tell them apart. */
const SHOWN = 12
const DAY = 86_400_000
/** A token lives this long after its last use (sliding). */
export const TOKEN_TTL = 90 * DAY
/** A pending login lives this long. */
export const LOGIN_TTL = 10 * 60_000
/** The CLI polls this often (seconds). */
export const POLL_INTERVAL = 2
/** last_used_at (and the expiry slide) is written at most this often. */
const TOUCH_EVERY = 60_000
const SEEN_EVERY = 5 * 60_000
/** Pending logins at once, server-wide: the start route is public, so it can't fill the table. */
const MAX_PENDING = 500

/** No vowels (no words), no look-alikes: 20^8 codes. */
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'

export function userCode(rnd = crypto.getRandomValues(new Uint8Array(8))): string {
  const s = Array.from(rnd, (b) => ALPHABET[b % ALPHABET.length]).join('')
  return `${s.slice(0, 4)}-${s.slice(4)}`
}

/** What a person typed or pasted (any case, with or without the dash) as stored, or null. */
export function normalizeCode(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 20) return null
  const s = v.toUpperCase().replace(/[^A-Z]/g, '')
  if (s.length !== 8 || [...s].some((ch) => !ALPHABET.includes(ch))) return null
  return `${s.slice(0, 4)}-${s.slice(4)}`
}

/** A token or login name (the CLI sends its hostname): printable, trimmed, ≤ 64. */
export function cleanName(v: unknown): string {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) : ''
  return s || 'cli'
}

export type StartedLogin = { deviceCode: string; userCode: string; expiresAt: number; interval: number }

/** A new pending login, or null when too many are pending. Expired ones are pruned first. */
export async function startLogin(db: D1Database, name: string, now = Date.now()): Promise<StartedLogin | null> {
  await db.prepare('DELETE FROM cli_logins WHERE expires_at < ?').bind(now - DAY).run()
  const pending = await db.prepare('SELECT COUNT(*) AS n FROM cli_logins WHERE expires_at > ? AND used_at IS NULL').bind(now).first<{ n: number }>()
  if ((pending?.n ?? 0) >= MAX_PENDING) return null
  const deviceCode = randomToken()
  const expiresAt = now + LOGIN_TTL
  // a clash on user_code is astronomically rare; try again rather than fail
  for (let i = 0; i < 3; i++) {
    const code = userCode()
    const r = await db
      .prepare('INSERT OR IGNORE INTO cli_logins (device_hash, user_code, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(await sha256Hex(deviceCode), code, name, now, expiresAt)
      .run()
    if (r.meta.changes) return { deviceCode, userCode: code, expiresAt, interval: POLL_INTERVAL }
  }
  return null
}

type LoginRow = { device_hash: string; user_code: string; name: string; created_at: number; expires_at: number; user_id: string | null; confirmed_at: number | null; used_at: number | null }

export type LoginError = 'invalid' | 'expired' | 'used'
export type PendingLogin = { userCode: string; name: string; createdAt: number; expiresAt: number }

const loginState = (r: LoginRow | null, now: number): LoginRow | LoginError => {
  if (!r) return 'invalid'
  if (r.used_at || r.confirmed_at) return 'used'
  if (r.expires_at <= now) return 'expired'
  return r
}

/** For the confirm page: what is waiting under this code. */
export async function lookupLogin(db: D1Database, code: unknown, now = Date.now()): Promise<PendingLogin | LoginError> {
  const c = normalizeCode(code)
  if (!c) return 'invalid'
  const r = loginState(await db.prepare('SELECT * FROM cli_logins WHERE user_code = ?').bind(c).first<LoginRow>(), now)
  if (typeof r === 'string') return r
  return { userCode: r.user_code, name: r.name, createdAt: r.created_at, expiresAt: r.expires_at }
}

/** The signed-in user says yes: the login is bound to them. Once. */
export async function confirmLogin(db: D1Database, code: unknown, userId: string, now = Date.now()): Promise<PendingLogin | LoginError> {
  const p = await lookupLogin(db, code, now)
  if (typeof p === 'string') return p
  const r = await db
    .prepare('UPDATE cli_logins SET user_id = ?, confirmed_at = ? WHERE user_code = ? AND confirmed_at IS NULL AND used_at IS NULL AND expires_at > ?')
    .bind(userId, now, p.userCode, now)
    .run()
  return r.meta.changes ? p : 'used'
}

export type PollResult = { status: 'pending' } | { status: 'ok'; token: NewCliToken; user: User } | { status: LoginError }

/** The CLI's poll: pending until confirmed, then the token, once. A disabled user gets `invalid`. */
export async function pollLogin(db: D1Database, deviceCode: unknown, now = Date.now()): Promise<PollResult> {
  if (typeof deviceCode !== 'string' || !DEVICE_RE.test(deviceCode)) return { status: 'invalid' }
  const hash = await sha256Hex(deviceCode)
  const r = await db.prepare('SELECT * FROM cli_logins WHERE device_hash = ?').bind(hash).first<LoginRow>()
  if (!r) return { status: 'invalid' }
  if (r.used_at) return { status: 'used' }
  if (r.expires_at <= now) return { status: 'expired' }
  if (!r.confirmed_at || !r.user_id) return { status: 'pending' }
  const claimed = await db.prepare('UPDATE cli_logins SET used_at = ? WHERE device_hash = ? AND used_at IS NULL').bind(now, hash).run()
  if (!claimed.meta.changes) return { status: 'used' }
  const u = await db.prepare('SELECT id, email, is_admin FROM users WHERE id = ? AND disabled_at IS NULL').bind(r.user_id).first<{ id: string; email: string; is_admin: number }>()
  if (!u) return { status: 'invalid' }
  return { status: 'ok', token: await createToken(db, u.id, r.name, now), user: { id: u.id, email: u.email, isAdmin: !!u.is_admin } }
}

type TokenRow = { id: string; user_id: string; name: string; prefix: string; created_at: number; last_used_at: number | null; expires_at: number; revoked_at: number | null }
export type NewCliToken = CliToken & { token: string }

const toToken = (r: TokenRow): CliToken => ({ id: r.id, name: r.name, prefix: r.prefix, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at, revokedAt: r.revoked_at })

export async function createToken(db: D1Database, userId: string, name: string, now = Date.now()): Promise<NewCliToken> {
  const token = TOKEN_PREFIX + randomToken()
  const row: TokenRow = { id: crypto.randomUUID(), user_id: userId, name, prefix: token.slice(0, SHOWN), created_at: now, last_used_at: null, expires_at: now + TOKEN_TTL, revoked_at: null }
  await db
    .prepare('INSERT INTO cli_tokens (id, user_id, name, prefix, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(row.id, userId, name, row.prefix, await sha256Hex(token), now, row.expires_at)
    .run()
  return { ...toToken(row), token }
}

/** The user's tokens, newest first; revoked and expired ones too (for the record), the live ones first. */
export async function listTokens(db: D1Database, userId: string): Promise<CliToken[]> {
  const { results } = await db
    .prepare('SELECT id, user_id, name, prefix, created_at, last_used_at, expires_at, revoked_at FROM cli_tokens WHERE user_id = ? ORDER BY revoked_at IS NOT NULL, created_at DESC')
    .bind(userId)
    .all<TokenRow>()
  return results.map(toToken)
}

/** false when the user has no such live token. */
export async function revokeToken(db: D1Database, userId: string, id: string, now = Date.now()): Promise<boolean> {
  const r = await db.prepare('UPDATE cli_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').bind(now, id, userId).run()
  return r.meta.changes > 0
}

export type TokenAuth = { user: User; tokenId: string; tokenHash: string }

/**
 * The user behind a raw token, or null (malformed, unknown, revoked, expired, or the user is disabled). Use slides the
 * expiry and stamps last_used_at, at most once a minute.
 */
export async function userForToken(db: D1Database, raw: string | null | undefined, now = Date.now()): Promise<TokenAuth | null> {
  if (!raw || !TOKEN_RE.test(raw)) return null
  const hash = await sha256Hex(raw)
  const r = await db
    .prepare(
      `SELECT t.id AS token_id, t.expires_at, t.last_used_at, u.id, u.email, u.is_admin, u.last_seen_at
       FROM cli_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.revoked_at IS NULL AND u.disabled_at IS NULL`,
    )
    .bind(hash)
    .first<{ token_id: string; expires_at: number; last_used_at: number | null; id: string; email: string; is_admin: number; last_seen_at: number | null }>()
  if (!r || r.expires_at <= now) return null
  if (!r.last_used_at || r.last_used_at < now - TOUCH_EVERY)
    await db.prepare('UPDATE cli_tokens SET last_used_at = ?, expires_at = ? WHERE id = ?').bind(now, now + TOKEN_TTL, r.token_id).run()
  if (!r.last_seen_at || r.last_seen_at < now - SEEN_EVERY) await db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(now, r.id).run()
  return { user: { id: r.id, email: r.email, isAdmin: !!r.is_admin }, tokenId: r.token_id, tokenHash: hash }
}

/** Whether a token (by hash) still works: the tail object rechecks its sockets with this. */
export const LIVE_TOKEN_SQL = `SELECT t.token_hash AS id FROM cli_tokens t JOIN users u ON u.id = t.user_id
  WHERE t.token_hash IN (%s) AND t.revoked_at IS NULL AND t.expires_at > ? AND u.disabled_at IS NULL`
