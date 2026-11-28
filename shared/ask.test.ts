import { describe, expect, it } from 'vitest'
import { askBody, isBlank, proposalState, tailDrops } from './ask.ts'
import { defaultState } from './query/url.ts'

describe('askBody', () => {
  it('sends only the range from a blank page, so the model can pick the signal', () => {
    const b = askBody({ ...defaultState('spans'), range: { last: '6h' } }, '  slow checkouts  ', 'Europe/Dublin')
    expect(b).toEqual({ question: 'slow checkouts', timeZone: 'Europe/Dublin', timeRange: { last: '6h' } })
  })

  it('sends the page query as current when something is narrowed', () => {
    const st = { ...defaultState('logs'), filters: [{ field: 'service', op: 'eq' as const, value: 'api' }], search: 'boom' }
    const b = askBody(st, 'only errors', 'UTC')
    expect(b.current).toMatchObject({ signal: 'logs', filters: st.filters, search: 'boom', timeRange: { last: '15m' } })
    expect(b.current).not.toHaveProperty('limit')
    expect(b).not.toHaveProperty('timeRange')
  })

  it('sends the aggregate in aggregate mode', () => {
    const st = { ...defaultState('spans'), agg: { fn: 'p95' as const, field: 'duration_ns' }, groupBy: ['service'] }
    expect(askBody(st, 'by route too', 'UTC').current).toMatchObject({ agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['service'] })
  })

  it('caps the question', () => {
    expect(askBody(defaultState(), 'x'.repeat(900), 'UTC').question).toHaveLength(500)
  })

  it('gives the tail no range of its own', () => {
    expect(askBody(defaultState(), 'errors', 'UTC', 'tail')).not.toHaveProperty('timeRange')
    const st = { ...defaultState(), search: 'x', range: { last: '7d' } }
    expect(askBody(st, 'errors', 'UTC', 'tail').current?.timeRange).toEqual({ last: '15m' })
  })
})

describe('proposals', () => {
  const q = { signal: 'spans' as const, timeRange: { last: '1h' }, filters: [{ field: 'status', op: 'eq' as const, value: 'ERROR' }], agg: { fn: 'count' as const }, groupBy: ['service'] }

  it('become page state with the project', () => {
    expect(proposalState(q, 'demo')).toMatchObject({ project: 'demo', signal: 'spans', filters: q.filters, agg: { fn: 'count' }, groupBy: ['service'] })
  })

  it('lose the aggregate on the tail, and say so', () => {
    const st = proposalState(q, 'demo', 'tail')
    expect(st.agg).toBeUndefined()
    expect(st.groupBy).toEqual([])
    expect(tailDrops(q)).toHaveLength(2)
    expect(tailDrops({ ...q, agg: undefined, groupBy: undefined })).toEqual([])
  })

  it('blank means nothing narrowed', () => {
    expect(isBlank(defaultState())).toBe(true)
    expect(isBlank({ ...defaultState(), search: 'x' })).toBe(false)
  })
})
