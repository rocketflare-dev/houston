// drizzle-cube's result cache on Workers KV (binding CACHE): each entry is `{ value, cachedAt, ttlMs }` JSON, expired by
// KV itself (expirationTtl, at least KV's 60 s minimum) and checked on read, since KV may serve an entry a little late.
import type { CacheGetResult, CacheProvider } from 'drizzle-cube/server'

/** KV refuses an expirationTtl under 60 s. */
export const KV_MIN_TTL_S = 60

type Entry = { value: unknown; cachedAt: number; ttlMs: number }
type Kv = Pick<KVNamespace, 'get' | 'put' | 'delete' | 'list'>

/** Glob with one `*` (prefix*, *suffix, prefix*suffix) as drizzle-cube's providers read it; no `*` = the key itself. */
function matcher(pattern: string): { prefix: string; test: (k: string) => boolean } {
  const star = pattern.indexOf('*')
  if (star < 0) return { prefix: pattern, test: (k) => k === pattern }
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1).replace(/\*/g, '')
  return { prefix, test: (k) => k.startsWith(prefix) && k.endsWith(suffix) && k.length >= prefix.length + suffix.length }
}

export class KvCacheProvider implements CacheProvider {
  constructor(
    private kv: Kv,
    private defaultTtlMs = KV_MIN_TTL_S * 1000,
    private now: () => number = Date.now,
  ) {}

  private async entry(key: string): Promise<Entry | null> {
    const e = (await this.kv.get(key, 'json').catch(() => null)) as Entry | null
    if (!e || typeof e.cachedAt !== 'number' || typeof e.ttlMs !== 'number') return null
    return this.now() - e.cachedAt < e.ttlMs ? e : null
  }

  async get<T = unknown>(key: string): Promise<CacheGetResult<T> | null> {
    const e = await this.entry(key)
    if (!e) return null
    const ttlRemainingMs = Math.max(0, e.ttlMs - (this.now() - e.cachedAt))
    return { value: e.value as T, metadata: { cachedAt: e.cachedAt, ttlMs: e.ttlMs, ttlRemainingMs } }
  }

  async set<T = unknown>(key: string, value: T, ttlMs = this.defaultTtlMs): Promise<void> {
    const entry: Entry = { value, cachedAt: this.now(), ttlMs }
    await this.kv.put(key, JSON.stringify(entry), { expirationTtl: Math.max(KV_MIN_TTL_S, Math.ceil(ttlMs / 1000)) })
  }

  async delete(key: string): Promise<boolean> {
    const had = (await this.kv.get(key)) !== null
    await this.kv.delete(key)
    return had
  }

  /** Lists by the pattern's literal prefix (every page first, so deleting doesn't move the cursor), then deletes. */
  async deletePattern(pattern: string): Promise<number> {
    const m = matcher(pattern)
    const keys: string[] = []
    let cursor: string | undefined
    do {
      const page = await this.kv.list({ prefix: m.prefix, cursor })
      keys.push(...page.keys.map((k) => k.name).filter(m.test))
      cursor = page.list_complete ? undefined : page.cursor
    } while (cursor)
    await Promise.all(keys.map((k) => this.kv.delete(k)))
    return keys.length
  }

  async has(key: string): Promise<boolean> {
    return (await this.entry(key)) !== null
  }
}
