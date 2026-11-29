// The built-in dashboards against houston's cubes: every member they name exists, and every portlet's query compiles.
// Here rather than in shared/dashboards/ because the cube definitions are Worker code (shared/ imports none).
import { describe, expect, it } from 'vitest'
import { configMembers, newDashboardConfig, overviewConfig } from '../../../shared/dashboards/overview'
import { semanticLayerFor } from './app'
import { cubes } from './cubes'

const members = new Set(cubes('houston').flatMap((c) => [...Object.keys(c.measures), ...Object.keys(c.dimensions)].map((m) => `${c.name}.${m}`)))

describe('members', () => {
  it('the overview names only members the cubes have', () => {
    const names = configMembers(overviewConfig())
    expect(names.length).toBeGreaterThan(0)
    for (const m of names) expect(members.has(m), m).toBe(true)
  })

  it('a new dashboard names none: no portlets, no filters (the window is the top bar’s)', () => {
    expect(configMembers(newDashboardConfig())).toEqual([])
  })
})

describe('overview', () => {
  const config = overviewConfig()

  it('has a rows layout placing every portlet once', () => {
    expect(config.layoutMode).toBe('rows')
    const placed = config.rows!.flatMap((r) => r.columns.map((c) => c.portletId))
    expect(placed.sort()).toEqual(config.portlets.map((p) => p.id).sort())
    for (const r of config.rows!) expect(r.columns.reduce((s, c) => s + c.w, 0)).toBe(12)
  })

  it('maps every dashboard filter onto each portlet', () => {
    const filters = config.filters!.map((f) => f.id).sort()
    for (const p of config.portlets) expect(p.dashboardFilterMapping!.map((m) => (typeof m === 'string' ? m : m.filterId)).sort(), p.id).toEqual(filters)
  })

  it('compiles every portlet query', async () => {
    const sl = semanticLayerFor('houston', async () => ({ rows: [], columns: [] }))
    const ctx = { projects: [{ id: 'p1', slug: 'one', name: 'One' }], projectIds: ['p1'], scope: 'cross', window: { from: 0, to: 3600_000 }, now: 3600_000, userId: 'u' }
    for (const p of config.portlets) {
      const q = p.analysisConfig!.query
      const res = await sl.dryRun(q as never, ctx as never)
      expect(res.sql?.length ?? 0, p.id).toBeGreaterThan(0)
    }
  })
})
