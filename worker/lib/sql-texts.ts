// SQL texts, apart from the spans that ran them: a span carries a statement's hash, and R2 (`DATA`) the redacted text
// under `sql/<project id>/<hash>`, once. Basin can't read an attributes document over 2,000 bytes, and a statement
// alone may be longer.
//
// Requests share plain values only (which texts are stored, what a raw text hashed to), never a promise or a binding
// call: see the top of issues/record.ts.
import { isSqlText, NOT_SQL_SYSTEMS, QUERY_HASH, SQL_TEXT_KEYS } from '../../shared/sql-keys'
import { sqlIdentity } from '../../shared/otlp/sql-identity'
import type { Row } from '../../shared/otlp/validate'

/** The prefix of SQL texts in the bucket. Another kind of text gets its own. */
export const SQL_PREFIX = 'sql'
/** The most of one text that is stored, in bytes. */
export const MAX_TEXT_BYTES = 64 * 1024
/** New texts written per request; the rest are written when their statements next arrive, so a rare one could go missing: keep it high. */
export const MAX_PER_REQUEST = 100
/** Texts an isolate remembers as stored. */
const MAX_KNOWN = 10_000
/** Characters of SQL an isolate keeps with their hashes. */
const MAX_MEMO_CHARS = 2_000_000

/** Query languages other than SQL: redactSql would leave their values in, so those texts stay where they are. */
const NOT_SQL = new Set<string>(NOT_SQL_SYSTEMS)
const MYSQL = /^(?:mysql|mariadb)$/

type Hashed = { hash: string; text: string }

const known = new Set<string>()
const memo = new Map<string, Hashed>()
let memoChars = 0
/** Tests: a fresh isolate. */
export function resetSqlTexts() {
  known.clear()
  memo.clear()
  memoChars = 0
}

const cost = (key: string, h: Hashed) => key.length + h.text.length

async function hashOf(raw: string, mysql: boolean): Promise<Hashed | null> {
  const key = (mysql ? 'm' : 's') + raw
  const hit = memo.get(key)
  if (hit) {
    memo.delete(key) // to the end: the oldest goes first
    memo.set(key, hit)
    return hit
  }
  const id = sqlIdentity(raw, mysql)
  if (!id) return null
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id.normalized)))
  const h = { hash: Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join(''), text: id.text }
  if (cost(key, h) <= MAX_MEMO_CHARS / 10 && !memo.has(key)) {
    memo.set(key, h)
    memoChars += cost(key, h)
    for (const [k, v] of memo) {
      if (memoChars <= MAX_MEMO_CHARS) break
      memo.delete(k)
      memoChars -= cost(k, v)
    }
  }
  return h
}

/** The hash a statement gets at ingest, and its text without the literals. null: not SQL, or nothing in it. */
export async function hashStatement(raw: string, system: unknown): Promise<Hashed | null> {
  const s = String(system ?? '').toLowerCase()
  return NOT_SQL.has(s) ? null : hashOf(raw, MYSQL.test(s))
}

/**
 * Puts each span's query hash in its attributes, in place, and takes the SQL out when it will be `stored`. Returns the
 * texts to store, by hash. Never throws: a span it can't do keeps its text.
 */
export async function hashSql(spans: Row[], stored: boolean): Promise<Map<string, string>> {
  const texts = new Map<string, string>()
  try {
    for (const span of spans) {
      const a = span.attributes as Record<string, unknown> | undefined
      if (!a) continue
      const raw = SQL_TEXT_KEYS.map((k) => a[k]).find((v): v is string => typeof v === 'string' && v !== '')
      if (raw === undefined) continue
      const h = await hashStatement(raw, a['db.system.name'] ?? a['db.system'])
      if (!h) continue
      a[QUERY_HASH] = h.hash
      if (!stored) continue
      for (const k of Object.keys(a)) if (isSqlText(k)) delete a[k]
      if (!texts.has(h.hash)) texts.set(h.hash, h.text)
    }
  } catch (e) {
    console.error('sql texts: not hashed', e)
  }
  return texts
}

/** Stores a request's SQL once its send is done; nothing when any of it failed. Never rejects. */
export async function storeSql(bucket: R2Bucket, projectId: string, sent: Promise<{ failed: number }>, texts: Map<string, string>): Promise<void> {
  try {
    if (!(await sent).failed) await putTexts(bucket, SQL_PREFIX, projectId, texts)
  } catch (e) {
    console.error(`sql texts ${projectId}: not stored`, e)
  }
}

const keyOf = (prefix: string, projectId: string, hash: string) => `${prefix}/${projectId}/${hash}`

/** Writes the texts this isolate hasn't seen stored, creating only: the first text of a hash stays. */
export async function putTexts(bucket: R2Bucket, prefix: string, projectId: string, texts: Map<string, string>): Promise<void> {
  const fresh = [...texts].map(([hash, text]) => [keyOf(prefix, projectId, hash), text] as const).filter(([key]) => !known.has(key))
  if (fresh.length > MAX_PER_REQUEST) console.warn(`${prefix} texts ${projectId}: ${fresh.length - MAX_PER_REQUEST} of ${fresh.length} left for later`)
  const batch = fresh.slice(0, MAX_PER_REQUEST)
  // null means it was there already, as good as written
  const done = await Promise.allSettled(batch.map(async ([key, text]) => bucket.put(key, clip(text), { onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'text/plain; charset=utf-8' } })))
  let failed: unknown
  let failures = 0
  done.forEach((r, i) => {
    if (r.status === 'fulfilled') known.add(batch[i][0])
    else {
      failed = r.reason
      failures++
    }
  })
  for (const key of known) {
    if (known.size <= MAX_KNOWN) break
    known.delete(key)
  }
  if (failures) console.error(`${prefix} texts ${projectId}: ${failures} of ${batch.length} not stored`, failed)
}

/** The stored text, or null when there is none. */
export async function getText(bucket: R2Bucket, prefix: string, projectId: string, hash: string): Promise<string | null> {
  const o = await bucket.get(keyOf(prefix, projectId, hash))
  return o ? o.text() : null
}

/** At most MAX_TEXT_BYTES of UTF-8, cut between characters and marked with an ellipsis. */
function clip(text: string): string {
  if (text.length * 3 <= MAX_TEXT_BYTES) return text
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= MAX_TEXT_BYTES) return text
  let end = MAX_TEXT_BYTES - 3 // the ellipsis is three bytes
  while ((bytes[end] & 0xc0) === 0x80) end--
  return new TextDecoder().decode(bytes.subarray(0, end)) + '…'
}
