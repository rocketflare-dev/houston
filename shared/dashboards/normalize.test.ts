import { describe, expect, it } from 'vitest'
import { agentDashboard, RELATIVE } from './agent-dashboard.fixture.ts'
import { ownTimeless, timelessQuery } from './normalize.ts'

type Q = { filters?: unknown[]; timeDimensions?: Record<string, unknown>[] }
const queryOf = (c: ReturnType<typeof agentDashboard>, id: string) => c.portlets.find((p) => p.id === id)!.analysisConfig!.query as Q
const mappingOf = (c: ReturnType<typeof agentDashboard>, id: string) => c.portlets.find((p) => p.id === id)!.dashboardFilterMapping

describe('ownTimeless', () => {
  it.each([['absolute', undefined], ['relative', RELATIVE]])('drops the time filter and its mappings (%s range)', (_, range) => {
    const c = ownTimeless(agentDashboard(range))
    expect(c.filters!.map((f) => f.id)).toEqual(['service', 'route'])
    expect(mappingOf(c, 'p95-latency')).toEqual(['service', 'route'])
    expect(mappingOf(c, 'volume-by-hour')).toEqual(['service'])
  })

  it('drops inDateRange filters and keeps the others', () => {
    expect(queryOf(ownTimeless(agentDashboard(RELATIVE)), 'error-rate').filters).toEqual([{ member: 'Spans.httpRoute', operator: 'set' }])
  })

  it('drops a time dimension’s dateRange and keeps its granularity', () => {
    expect(queryOf(ownTimeless(agentDashboard(RELATIVE)), 'volume-by-hour').timeDimensions).toEqual([{ dimension: 'Spans.ts', granularity: 'hour' }])
  })

  it('leaves markdown, layout and the rest of the config as they were', () => {
    const before = agentDashboard()
    const after = ownTimeless(before)
    expect(after.portlets.map((p) => [p.id, p.x, p.y, p.w, p.h])).toEqual(before.portlets.map((p) => [p.id, p.x, p.y, p.w, p.h]))
    expect(after.portlets[0]).toEqual(before.portlets[0])
    expect(after.colorPalette).toBe(before.colorPalette)
  })

  it('is idempotent', () => {
    const once = ownTimeless(agentDashboard())
    expect(ownTimeless(once)).toEqual(once)
  })

  it('cleans the legacy query string too', () => {
    const legacy = { portlets: [{ id: 'a', title: 'a', query: JSON.stringify({ measures: ['Spans.count'], filters: [{ member: 'Spans.ts', operator: 'inDateRange', values: ['today'] }] }), chartType: 'bar', w: 6, h: 4, x: 0, y: 0 }] }
    const out = ownTimeless(legacy as never).portlets[0] as unknown as { query: string }
    expect(JSON.parse(out.query)).toEqual({ measures: ['Spans.count'] })
  })
})

describe('timelessQuery', () => {
  it('strips through and/or groups and drops a group left empty', () => {
    const q = {
      measures: ['Spans.count'],
      filters: [
        { and: [{ member: 'Spans.ts', operator: 'inDateRange', values: ['today'] }, { member: 'Spans.kind', operator: 'equals', values: ['SERVER'] }] },
        { or: [{ member: 'Spans.ts', operator: 'notInDateRange', values: ['yesterday'] }] },
      ],
    }
    expect(timelessQuery(q)).toEqual({ measures: ['Spans.count'], filters: [{ and: [{ member: 'Spans.kind', operator: 'equals', values: ['SERVER'] }] }] })
  })

  it('cleans each part of a multi-query', () => {
    const part = { measures: ['Spans.count'], timeDimensions: [{ dimension: 'Spans.ts', granularity: 'hour', dateRange: 'last 7 days' }] }
    expect(timelessQuery({ queries: [part, part] })).toEqual({ queries: [0, 1].map(() => ({ measures: ['Spans.count'], timeDimensions: [{ dimension: 'Spans.ts', granularity: 'hour' }] })) })
  })

  it('leaves a retention query, whose range is part of the analysis', () => {
    const q = { retention: { timeDimension: 'Spans.ts', dateRange: { start: '2026-01-01', end: '2026-01-07' } } }
    expect(timelessQuery(q)).toBe(q)
  })
})
