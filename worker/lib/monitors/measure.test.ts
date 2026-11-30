// measure, series and dryRun against a fake Basin: the chart covers the evaluator's groups, its windows line up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evalWindow, MAX_GROUPS, monitorSpecSchema } from '../../../shared/monitors'
import { fakeBasin, testEnv, type TestEnv } from '../test-app'
import { dryRun, MAX_SERIES_BUCKETS, measure, series, seriesRange } from './measure'

const MIN = 60_000
const NOW = Date.parse('2026-11-28T12:00:30.000Z')
const spec = monitorSpecSchema.parse({ name: 'slow', signal: 'spans', agg: { fn: 'p95', field: 'duration_ns' }, groupBy: 'http_route', op: 'gt', threshold: 5e8, windowMs: 5 * MIN, intervalMs: MIN })

let t: TestEnv
let basin: ReturnType<typeof fakeBasin>
const waitUntil = (p: Promise<unknown>) => void t.pending.push(p)

beforeEach(() => {
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
  basin = fakeBasin((sql) => (sql.includes('date_bin') ? [{ bucket: '2026-11-28T11:50:00.000Z', http_route: '/a', value: 1 }] : [{ http_route: '/a', value: 6e8 }]))
  vi.stubGlobal('fetch', basin.fetch)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('series', () => {
  it('charts the groups the evaluation of the latest window checks', async () => {
    await measure(t.env, 'p1', spec, NOW, waitUntil)
    await series(t.env, 'p1', spec, 3, NOW, waitUntil)
    const [measured, charted] = basin.queries
    expect(measured).toContain(`LIMIT ${MAX_GROUPS}`)
    expect(charted).toContain(`WITH "measured" AS (\n${measured}\n)`)
  })

  it('answers buckets the size of the window over whole windows ending where evaluations end', async () => {
    const r = await series(t.env, 'p1', spec, 3, NOW, waitUntil)
    expect(r.bucketSeconds).toBe(300)
    expect(r.topN).toBe(MAX_GROUPS)
    expect(r.meta).toMatchObject({ from: evalWindow(NOW, spec.windowMs).to - 3 * 3_600_000, to: evalWindow(NOW, spec.windowMs).to })
    expect(r.buckets).toHaveLength(1)
    await Promise.all(t.pending)
    expect(t.sqlite.prepare("SELECT kind FROM query_stats").all()).toEqual([{ kind: 'monitor_series' }])
  })

  it('an ungrouped monitor has one series', async () => {
    const r = await series(t.env, 'p1', { ...spec, groupBy: undefined }, 1, NOW, waitUntil)
    expect(r.topN).toBeNull()
    expect(basin.queries[0]).not.toContain('WITH')
  })
})

describe('seriesRange', () => {
  it('is whole windows back from the evaluation window end', () => {
    const { to } = evalWindow(NOW, 5 * MIN)
    expect(seriesRange(NOW, 5 * MIN, 3)).toEqual({ from: to - 36 * 5 * MIN, to })
    // a 2-hour window over 3 hours rounds up to two windows
    expect(seriesRange(NOW, 120 * MIN, 3)).toEqual({ from: to - 240 * MIN, to })
  })

  it('caps the windows a chart has', () => {
    const r = seriesRange(NOW, MIN, 24)
    expect((r.to - r.from) / MIN).toBe(MAX_SERIES_BUCKETS)
  })
})

describe('dryRun', () => {
  it('evaluates from the given states and saves nothing', async () => {
    const r = await dryRun(t.env, 'p1', spec, new Map(), false, NOW, waitUntil)
    expect(r).toMatchObject({ state: 'firing', notices: 1, groups: [{ key: '/a', state: 'firing' }], window: evalWindow(NOW, spec.windowMs) })
    expect(t.sqlite.prepare('SELECT COUNT(*) AS n FROM monitor_groups').get()).toEqual({ n: 0 })
  })

  it('a muted test sends nothing', async () => {
    expect((await dryRun(t.env, 'p1', spec, new Map(), true, NOW, waitUntil)).notices).toBe(0)
  })
})
