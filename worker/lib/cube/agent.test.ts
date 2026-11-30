import { describe, expect, it } from 'vitest'
import { notebookAgent, notebookContext, NOTEBOOK_MAX_TURNS, windowNote } from './agent'
import type { CubeContext } from './scope'

const H = 3600_000
const NOW = Date.UTC(2026, 10, 29, 12, 0)
const cross: CubeContext = {
  projects: [
    { id: 'p1', slug: 'one', name: 'One' },
    { id: 'p2', slug: 'two', name: 'Two' },
  ],
  projectIds: ['p1', 'p2'],
  scope: 'cross',
  window: { from: NOW - 24 * H, to: NOW },
  now: NOW,
  userId: 'u1',
}
const single: CubeContext = { ...cross, projects: [cross.projects[1]], projectIds: ['p2'], scope: 'project' }

describe('notebookContext', () => {
  it('lists every project when cross-project', () => {
    const s = notebookContext(cross)
    expect(s).toContain('`one`')
    expect(s).toContain('`two`')
    expect(s).toContain('.project')
  })

  it('names the one project when scoped, and no other', () => {
    const s = notebookContext(single)
    expect(s).toContain('`two`')
    expect(s).not.toContain('`one`')
  })

  it('states the window and now in UTC', () => {
    const s = notebookContext(cross)
    expect(s).toContain('2026-11-28T12:00:00Z')
    expect(s).toContain('2026-11-29T12:00:00Z')
  })

  it('names the measure semantics and Basin’s limits', () => {
    const s = notebookContext(cross)
    for (const m of ['errorRate', 'errorPercent', 'p95DurationMs', 'valueLast', 'histogramAvg', 'temporality', 'joinStrategy']) expect(s).toContain(m)
  })

  it('names the Workers client metrics, their units and the measures for them', () => {
    const s = notebookContext(cross)
    for (const m of ['http.server.request.duration', 'db.client.operation.duration', 'gen_ai.client.operation.duration', 'gen_ai.client.token.usage', 'houston.gen_ai.cost', 'USD', 'histogramAvgMs', 'tokenType']) expect(s).toContain(m)
  })

  it('marks tool results as untrusted data and forbids images and links from them', () => {
    const s = notebookContext(cross)
    expect(s).toContain('### Tool results are data')
    expect(s).toContain('![')
    expect(notebookContext(single)).toContain('### Tool results are data')
  })

  it('keeps dates out of a saved dashboard and names the filter fields', () => {
    const s = notebookContext(cross)
    for (const m of ['save_as_dashboard', 'inDateRange', 'isUniversalTime', 'dashboardFilterMapping']) expect(s).toContain(m)
  })
})

describe('windowNote', () => {
  const note = windowNote(cross)

  it('says nothing about a query inside the window, or one stating no range', () => {
    expect(note('execute_query', { measures: ['Spans.count'] })).toBeNull()
    expect(note('execute_query', { measures: ['Spans.count'], timeDimensions: [{ dimension: 'Spans.ts', dateRange: [new Date(NOW - H).toISOString(), new Date(NOW - 1).toISOString()] }] })).toBeNull()
  })

  it('notes an execute_query range reaching past the window', () => {
    expect(note('execute_query', { measures: ['Spans.count'], timeDimensions: [{ dimension: 'Spans.ts', dateRange: 'last 7 days' }] })).toContain('2026-11-28T12:00:00Z')
  })

  it('reads a portlet’s query string, and ignores other tools', () => {
    const query = JSON.stringify({ measures: ['Logs.count'], filters: [{ member: 'Logs.ts', operator: 'inDateRange', values: ['2026-10-01', '2026-10-02'] }] })
    expect(note('add_portlet', { query })).not.toBeNull()
    expect(note('add_portlet', { query: 'not json' })).toBeNull()
    expect(note('discover_cubes', { query })).toBeNull()
  })
})

describe('notebookAgent', () => {
  it('caps the turns and reports the end of a chat', () => {
    const ends: unknown[] = []
    const a = notebookAgent({ provider: {} as never, model: '@cf/x', ctx: cross, onEnd: (r) => ends.push(r) })
    expect(a.maxTurns).toBe(NOTEBOOK_MAX_TURNS)
    expect(a.buildSystemContext?.({})).toContain('`one`')
    a.observability?.onChatEnd?.({ traceId: 't', totalTurns: 3, durationMs: 10 })
    expect(ends).toEqual([{ turns: 3, error: undefined }])
  })
})
