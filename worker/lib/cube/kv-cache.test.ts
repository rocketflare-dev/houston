import { describe, expect, it } from 'vitest'
import { fakeKv } from '../test-app'
import { KvCacheProvider } from './kv-cache'

const clock = (t0 = 1_000_000) => {
  const c = { t: t0, now: () => c.t }
  return c
}

describe('KvCacheProvider', () => {
  it('stores {value, cachedAt, ttlMs} with an expirationTtl of at least 60 s', async () => {
    const kv = fakeKv()
    const c = clock()
    const p = new KvCacheProvider(kv, 60_000, c.now)
    await p.set('k', { rows: [1] }, 5_000)
    expect(JSON.parse(kv.data.get('k')!.value)).toEqual({ value: { rows: [1] }, cachedAt: c.t, ttlMs: 5_000 })
    expect(kv.data.get('k')!.expirationTtl).toBe(60)
    await p.set('long', 1, 300_000)
    expect(kv.data.get('long')!.expirationTtl).toBe(300)
  })

  it('reads back with metadata, and misses once the entry is past its ttl', async () => {
    const c = clock()
    const p = new KvCacheProvider(fakeKv(), 60_000, c.now)
    await p.set('k', 'v')
    c.t += 20_000
    expect(await p.get('k')).toEqual({ value: 'v', metadata: { cachedAt: c.t - 20_000, ttlMs: 60_000, ttlRemainingMs: 40_000 } })
    expect(await p.has('k')).toBe(true)
    c.t += 40_000
    expect(await p.get('k')).toBeNull()
    expect(await p.has('k')).toBe(false)
    expect(await p.get('missing')).toBeNull()
  })

  it('delete says whether the key was there', async () => {
    const p = new KvCacheProvider(fakeKv())
    await p.set('k', 1)
    expect(await p.delete('k')).toBe(true)
    expect(await p.delete('k')).toBe(false)
  })

  it('deletePattern lists by prefix across pages and matches the glob', async () => {
    const kv = fakeKv()
    kv.pageSize = 2
    const p = new KvCacheProvider(kv)
    for (const k of ['cube:v1:a:1', 'cube:v1:a:2', 'cube:v1:a:3x', 'cube:v1:b:1', 'other']) await p.set(k, 1)
    expect(await p.deletePattern('cube:v1:a:*')).toBe(3)
    expect([...kv.data.keys()].sort()).toEqual(['cube:v1:b:1', 'other'])
    expect(await p.deletePattern('cube:*:1')).toBe(1)
    expect(await p.deletePattern('other')).toBe(1)
    expect(kv.data.size).toBe(0)
  })
})
