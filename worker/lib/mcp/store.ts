// The MCP server's connections (mcp_grants) and tokens in D1, its on/off switch and its URLs. How tokens are issued is
// oauth.ts; accessFor is the one place a raw access token becomes a user.
import type { Connection, McpScope } from '../../../shared/mcp'
import type { User } from '../../../shared/types'
import { appOrigin, sha256Hex } from '../auth-utils'

const DAY = 86_400_000
/** A connection ends this long after its last use, and this long after it was made whatever its use. */
export const GRANT_IDLE = 30 * DAY
export const GRANT_MAX = 90 * DAY
export const ACCESS_TTL = 60 * 60_000
/** last_used_at is written at most this often. */
const TOUCH_EVERY = 60_000
const SEEN_EVERY = 5 * 60_000
/** Ended connections stay listed this long. */
export const ENDED_TTL = 30 * DAY

/** Raw access tokens: `hsm_` + 43 base64url chars (CLI tokens are `hsc_`). Refresh tokens: `hsmr_` + 43. */
export const ACCESS_PREFIX = 'hsm_'
export const REFRESH_PREFIX = 'hsmr_'
const ACCESS_RE = /^hsm_[A-Za-z0-9_-]{43}$/

// --- URLs ---

/** The public origin, which is also the OAuth issuer. */
export const issuerOf = (env: Pick<Env, 'APP_URL'>, requestUrl: string) => new URL(appOrigin(env.APP_URL, requestUrl)).origin
/** The MCP server's URL: what a client connects to, and the OAuth resource a connection is bound to. */
export const resourceUrl = (env: Pick<Env, 'APP_URL'>, requestUrl: string) => `${issuerOf(env, requestUrl)}/mcp`
/** Its metadata document (RFC 9728), for `WWW-Authenticate: Bearer resource_metadata="…"`. */
export const resourceMetadataUrl = (env: Pick<Env, 'APP_URL'>, requestUrl: string) => `${issuerOf(env, requestUrl)}/.well-known/oauth-protected-resource/mcp`

// --- the switch ---

const ENABLED_KEY = 'mcp_enabled'

/** On unless an admin turned it off (no row = on). Read every time, so the switch works at once. */
export async function mcpEnabled(db: D1Database): Promise<boolean> {
  return (await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(ENABLED_KEY).first<{ value: string }>())?.value !== '0'
}

export async function setMcpEnabled(db: D1Database, on: boolean): Promise<void> {
  await db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(ENABLED_KEY, on ? '1' : '0').run()
}

// --- live connections ---

/** A connection `g` of user `u` that works now, on this server. Its parameters are ?1 to ?3: `liveArgs`. */
export const LIVE = 'g.revoked_at IS NULL AND g.expires_at > ?1 AND g.last_used_at > ?2 AND g.resource = ?3 AND u.disabled_at IS NULL'
export const liveArgs = (now: number, resource: string) => [now, now - GRANT_IDLE, resource] as const

export const scopesOf = (v: string) => v.split(' ') as McpScope[]

export type McpAccess = { user: User; grantId: string; clientId: string; scopes: McpScope[]; lastUsedAt: number }

/**
 * Who a raw access token acts as, or null: malformed, unknown, expired, for another server, or of a connection that
 * was revoked, has lapsed, or whose user is disabled. The user is read live. Call `touchAccess` after using it.
 */
export async function accessFor(db: D1Database, raw: string | null | undefined, resource: string, now = Date.now()): Promise<McpAccess | null> {
  if (!raw || !ACCESS_RE.test(raw)) return null
  const r = await db
    .prepare(
      `SELECT g.id AS grant_id, g.client_id, g.scopes, g.last_used_at, u.id, u.email, u.is_admin
       FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.user_id
       WHERE t.token_hash = ?4 AND t.kind = 'access' AND t.expires_at > ?1 AND ${LIVE}`,
    )
    .bind(...liveArgs(now, resource), await sha256Hex(raw))
    .first<{ grant_id: string; client_id: string; scopes: string; last_used_at: number; id: string; email: string; is_admin: number }>()
  return r && { user: { id: r.id, email: r.email, isAdmin: !!r.is_admin }, grantId: r.grant_id, clientId: r.client_id, scopes: scopesOf(r.scopes), lastUsedAt: r.last_used_at }
}

/** Marks a connection used (which keeps it from lapsing) and its user seen, at most once a minute. */
export async function touchAccess(db: D1Database, a: Pick<McpAccess, 'grantId' | 'lastUsedAt' | 'user'>, now = Date.now()): Promise<void> {
  if (a.lastUsedAt > now - TOUCH_EVERY) return
  await db.batch([
    db.prepare('UPDATE mcp_grants SET last_used_at = ? WHERE id = ? AND last_used_at < ?').bind(now, a.grantId, now),
    db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)').bind(now, a.user.id, now - SEEN_EVERY),
  ])
}

// --- listing and ending ---

type GrantRow = { id: string; client_id: string; client_name: string; scopes: string; created_at: number; last_used_at: number; expires_at: number; revoked_at: number | null; revoke_reason: string | null }

/** The user's connections, the live ones first, then newest first; ended ones stay for 30 days. */
export async function listConnections(db: D1Database, userId: string, now = Date.now()): Promise<Connection[]> {
  const { results } = await db
    .prepare('SELECT id, client_id, client_name, scopes, created_at, last_used_at, expires_at, revoked_at, revoke_reason FROM mcp_grants WHERE user_id = ? ORDER BY created_at DESC, id')
    .bind(userId)
    .all<GrantRow>()
  const list = results.map(
    (r): Connection => ({
      id: r.id,
      clientName: r.client_name,
      clientHost: new URL(r.client_id).host,
      scopes: scopesOf(r.scopes),
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      expiresAt: Math.min(r.expires_at, r.last_used_at + GRANT_IDLE),
      revokedAt: r.revoked_at,
      revokeReason: r.revoke_reason,
    }),
  )
  const live = (c: Connection) => !c.revokedAt && c.expiresAt > now
  return [...list.filter(live), ...list.filter((c) => !live(c))]
}

export type RevokeReason = 'user' | 'client' | 'code_reused' | 'refresh_reused' | 'user_disabled'

/** Ends one connection (of `userId`, when given) and drops its tokens. false when there is none to end. */
export async function revokeGrant(db: D1Database, id: string, reason: RevokeReason, now = Date.now(), userId?: string): Promise<boolean> {
  const [ended] = await db.batch([
    db.prepare('UPDATE mcp_grants SET revoked_at = ?1, revoke_reason = ?2 WHERE id = ?3 AND revoked_at IS NULL AND (?4 IS NULL OR user_id = ?4)').bind(now, reason, id, userId ?? null),
    db.prepare('DELETE FROM mcp_tokens WHERE grant_id = (SELECT id FROM mcp_grants WHERE id = ? AND revoked_at IS NOT NULL)').bind(id),
  ])
  return ended.meta.changes > 0
}

/** Ends everything a user connected, with approvals not collected yet: for the batch that disables or deletes them. */
export const endConnections = (db: D1Database, userId: string, now: number) => [
  db.prepare('DELETE FROM oauth_requests WHERE user_id = ?').bind(userId),
  db.prepare('DELETE FROM mcp_tokens WHERE grant_id IN (SELECT id FROM mcp_grants WHERE user_id = ?)').bind(userId),
  db.prepare("UPDATE mcp_grants SET revoked_at = ?, revoke_reason = 'user_disabled' WHERE user_id = ? AND revoked_at IS NULL").bind(now, userId),
]

// --- pruning ---

/** Rows per statement. A connection takes its tokens with it (an hourly refresh leaves ~2,000 over 90 days). */
export const PRUNE_BATCH = 2_000
export const PRUNE_GRANTS = 20

/**
 * Hourly, from the cron, one bounded statement each (what is left, the next run takes): requests a day after they end
 * (until then a code used twice is noticed), expired tokens, connections 30 days after they ended, and clients
 * whose cached document is stale and that no request names.
 */
export async function pruneMcp(db: D1Database, now = Date.now()): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM oauth_requests WHERE id IN (SELECT id FROM oauth_requests WHERE expires_at < ? ORDER BY expires_at LIMIT ?)').bind(now - DAY, PRUNE_BATCH),
    db.prepare('DELETE FROM mcp_tokens WHERE token_hash IN (SELECT token_hash FROM mcp_tokens WHERE expires_at < ? ORDER BY expires_at LIMIT ?)').bind(now, PRUNE_BATCH),
    db.prepare('DELETE FROM mcp_grants WHERE id IN (SELECT id FROM mcp_grants WHERE revoked_at < ?1 OR expires_at < ?1 OR last_used_at < ?2 LIMIT ?3)').bind(now - ENDED_TTL, now - ENDED_TTL - GRANT_IDLE, PRUNE_GRANTS),
    db.prepare('DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients c WHERE fetched_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_requests r WHERE r.client_id = c.client_id) LIMIT ?)').bind(now - DAY, PRUNE_BATCH),
  ])
}
