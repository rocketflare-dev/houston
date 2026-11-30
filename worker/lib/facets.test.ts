// Facet lookups on the real migrations with a recording Basin runner: cache, single flight, errors.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BasinError, type BasinRunner } from './basin'
import { cachedValues, FACET_TTL_MS, topValues, type FacetDeps } from './facets'
import { testEnv, type TestEnv } from './test-app'

const NOW = Date.parse('2026-11-28T12:00:00.000Z')

let t: TestEnv
let runs: { sql: string; kind: string }[]
let answer: () => Promise<Record<string, unknown>[]>

const deps = (): FacetDeps => {
  const basin: BasinRunner = async (sql, o) => {
    runs.push({ sql, kind: o.kind })
    return { rows: await answer(), columns: [], ms: 1, bytesScanned: 0, filesScanned: 0 }
  }
  return { db: t.env.DB, basin, ctx: { projectId: 'p1', now: NOW, namespace: 'houston' }, waitUntil: (p) => void t.pending.push(p) }
}
const settled = () => Promise.all(t.pending.splice(0))
const cacheRows = () => t.sqlite.prepare('SELECT field, window, values_json FROM facet_cache').all()

beforeEach(() => {
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  runs = []
  answer = async () => [{ value: 'api', count: '7' }]
})
afterEach(() => vi.restoreAllMocks())

describe('topValues', () => {
  it('a miss runs the facet query once and stores the values', async () => {
    const f = await topValues(deps(), 'logs', 'service', '1h')
    expect(f).toEqual({ values: [{ value: 'api', count: 7 }], computedAt: NOW, cached: false })
    expect(runs).toHaveLength(1)
    expect(runs[0].kind).toBe('facet')
    expect(runs[0].sql).toContain(`"project_id" = 'p1'`)
    await settled()
    expect(cacheRows()).toEqual([{ field: 'service', window: '1h', values_json: JSON.stringify(f.values) }])
  })

  it('a fresh cache entry skips Basin', async () => {
    await topValues(deps(), 'logs', 'service', '1h')
    await settled()
    const f = await topValues(deps(), 'logs', 'service', '1h')
    expect(f).toMatchObject({ cached: true, computedAt: NOW })
    expect(runs).toHaveLength(1)
  })

  it('an entry older than the TTL is a miss', async () => {
    t.sqlite.prepare('INSERT INTO facet_cache (project_id, signal, field, window, values_json, computed_at) VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'logs', 'service', '1h', '[]', NOW - FACET_TTL_MS)
    expect((await topValues(deps(), 'logs', 'service', '1h')).cached).toBe(false)
    expect(runs).toHaveLength(1)
  })

  it('concurrent misses for the same key run Basin once', async () => {
    const waiting: (() => void)[] = []
    answer = () => new Promise((r) => void waiting.push(() => r([{ value: 'api', count: 1 }])))
    const a = topValues(deps(), 'logs', 'service', '1h')
    const b = topValues(deps(), 'logs', 'service', '1h')
    const other = topValues(deps(), 'logs', 'service', '24h')
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    for (const release of waiting) release()
    const [x, y] = await Promise.all([a, b])
    expect(x).toEqual(y)
    await other
    expect(runs).toHaveLength(2)
  })

  it('a failed run throws and stores nothing; the next lookup tries again', async () => {
    answer = async () => {
      throw new BasinError('timeout', 'slow')
    }
    await expect(topValues(deps(), 'logs', 'service', '1h')).rejects.toBeInstanceOf(BasinError)
    await settled()
    expect(cacheRows()).toEqual([])
    answer = async () => []
    await topValues(deps(), 'logs', 'service', '1h')
    expect(runs).toHaveLength(2)
  })
})

describe('cachedValues', () => {
  it('caches any list under its own key', async () => {
    const fresh = vi.fn(async () => [{ value: 'attr.order.id', count: 3 }])
    await cachedValues(deps(), 'logs', '@keys', '1h', fresh)
    await settled()
    expect((await cachedValues(deps(), 'logs', '@keys', '1h', fresh)).cached).toBe(true)
    expect(fresh).toHaveBeenCalledTimes(1)
  })
})
