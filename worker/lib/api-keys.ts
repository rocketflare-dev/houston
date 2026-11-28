import type { ApiKey, NewApiKey } from '../../shared/types'
import { randomToken, sha256Hex } from './auth-utils'

/** Raw keys: `hs_` + 43 base64url chars. */
export const KEY_PREFIX = 'hs_'
const KEY_RE = /^hs_[A-Za-z0-9_-]{43}$/
/** How much of the key is kept in the clear, so people can tell keys apart. */
const SHOWN = 10
/** last_used_at is only written when older than this, so ingest doesn't write on every request. */
const TOUCH_EVERY = 60 * 1000

type Row = { id: string; project_id: string; name: string; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null }

const toKey = (r: Row): ApiKey => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  prefix: r.prefix,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
})

export const generateKey = () => KEY_PREFIX + randomToken()

export async function createKey(db: D1Database, projectId: string, name: string, now = Date.now()): Promise<NewApiKey> {
  const key = generateKey()
  const row: Row = { id: crypto.randomUUID(), project_id: projectId, name, prefix: key.slice(0, SHOWN), created_at: now, last_used_at: null, revoked_at: null }
  await db
    .prepare('INSERT INTO api_keys (id, project_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(row.id, projectId, name, row.prefix, await sha256Hex(key), now)
    .run()
  return { ...toKey(row), key }
}

export async function listKeys(db: D1Database, projectId: string): Promise<ApiKey[]> {
  const { results } = await db
    .prepare('SELECT id, project_id, name, prefix, created_at, last_used_at, revoked_at FROM api_keys WHERE project_id = ? ORDER BY created_at DESC')
    .bind(projectId)
    .all<Row>()
  return results.map(toKey)
}

/** false when there's no such live key in the project. */
export async function revokeKey(db: D1Database, projectId: string, keyId: string, now = Date.now()): Promise<boolean> {
  const res = await db
    .prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND project_id = ? AND revoked_at IS NULL')
    .bind(now, keyId, projectId)
    .run()
  return res.meta.changes > 0
}

/** The project a raw key belongs to, or null (malformed, unknown or revoked). Stamps last_used_at at most once a minute. */
export async function projectForKey(db: D1Database, rawKey: string | null | undefined, now = Date.now()): Promise<{ projectId: string; keyId: string } | null> {
  if (!rawKey || !KEY_RE.test(rawKey)) return null
  const r = await db
    .prepare('SELECT id, project_id, last_used_at FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL')
    .bind(await sha256Hex(rawKey))
    .first<{ id: string; project_id: string; last_used_at: number | null }>()
  if (!r) return null
  if (!r.last_used_at || r.last_used_at < now - TOUCH_EVERY)
    await db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(now, r.id).run()
  return { projectId: r.project_id, keyId: r.id }
}
