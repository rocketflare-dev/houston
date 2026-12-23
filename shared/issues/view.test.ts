import { describe, expect, it } from 'vitest'
import { stackTotals } from '../chart.ts'
import { rangeFromSearch } from '../query/range.ts'
import { parseState, parseTraceSearch } from '../query/url.ts'
import { HOUR_MS } from './api.ts'
import { deploysQuery, issueBuckets, issueFilters, issueHref, issueIdentity, issuesHref, issuesSearch, lastSeenRange, sampleHref } from './view.ts'

const T = Date.parse('2026-12-01T10:30:00Z')
const search = (href: string) => href.slice(href.indexOf('?') + 1)

describe('the list’s filters in the URL', () => {
  it('reads what `houston issues list --url` writes', () => {
    expect(issueFilters('project=one&last=24h&status=open')).toEqual({ status: 'open' })
    expect(issueFilters('project=one&last=7d&status=all&service=api&env=*')).toEqual({ status: 'all', service: 'api', env: '*' })
  })

  it('tells no env (the default) from an empty one (issues without)', () => {
    expect(issueFilters('')).not.toHaveProperty('env')
    expect(issueFilters('env=')).toEqual({ status: 'open', env: '' })
  })

  it('drops what the API would refuse', () => {
    expect(issueFilters(`status=closed&service=&env=${'e'.repeat(201)}`)).toEqual({ status: 'open' })
    expect(issueFilters(`service=${'s'.repeat(201)}`)).toEqual({ status: 'open' })
  })

  it('round-trips, odd names included', () => {
    for (const f of [{ status: 'open' as const }, { status: 'ignored' as const, service: 'a&b=c', env: '' }, { status: 'all' as const, env: 'eu/prod 1' }]) {
      expect(issueFilters(issuesSearch(f, { last: '7d' }))).toEqual(f)
      expect(rangeFromSearch(issuesSearch(f, { last: '7d' }))).toEqual({ last: '7d' })
    }
  })
})

describe('links', () => {
  it('state a range only when given one, so a page keeps the remembered one', () => {
    expect(issueHref('a'.repeat(32), { project: 'one' })).toBe(`/issues/${'a'.repeat(32)}?project=one`)
    expect(issueHref('a'.repeat(32))).toBe(`/issues/${'a'.repeat(32)}`)
    expect(issuesHref()).toBe('/issues')
    expect(rangeFromSearch(search(issueHref('a', { project: 'one', range: { from: 1, to: 2 } })))).toEqual({ from: 1, to: 2 })
  })

  it('a sample opens its trace at its span and time', () => {
    const href = sampleHref({ ts: T, source: 'spans', traceId: 'ab'.repeat(16), spanId: 'cd'.repeat(8), version: null }, { service: 'api', env: null }, 'one')
    expect(href.startsWith(`/traces/${'ab'.repeat(16)}?`)).toBe(true)
    expect(parseTraceSearch(search(href))).toEqual({ ts: T, span: 'cd'.repeat(8) })
  })

  it('a sample without a trace opens the errors around it, of its service and environment', () => {
    const st = parseState(search(sampleHref({ ts: T, source: 'logs', traceId: null, spanId: null, version: null }, { service: 'api', env: null }, 'one')))
    expect(st).toMatchObject({ project: 'one', signal: 'logs' })
    expect(st.filters).toEqual([{ field: 'service', op: 'eq', value: 'api' }, { field: 'env', op: 'exists', value: false }, { field: 'severity_number', op: 'gte', value: 17 }])
    const { from, to } = st.range as { from: number; to: number }
    expect(from < T && T < to).toBe(true)
  })

  it('the last-seen range covers the occurrence', () => {
    const r = lastSeenRange(T) as { from: number; to: number }
    expect(r.from < T && T < r.to).toBe(true)
  })
})

describe('issueBuckets', () => {
  const hour = Date.parse('2026-12-01T10:00:00Z')
  it('takes the larger of logs and spans per hour, zeros between, from the hour the window starts in', () => {
    const b = issueBuckets([{ hour: hour - 2 * HOUR_MS, logs: 1, spans: 5 }, { hour, logs: 2, spans: 1 }], T - 2 * HOUR_MS, T)
    expect(b.starts).toEqual([hour - 2 * HOUR_MS, hour - HOUR_MS, hour])
    expect(stackTotals(b)).toEqual([5, 0, 2])
    expect(b.series[0].total).toBe(7)
  })

  it('joins hours over a long window without losing any, each hour’s larger count first', () => {
    const from = T - 30 * 24 * HOUR_MS
    const rows = Array.from({ length: 24 }, (_, i) => ({ hour: hour - (i * 30) * HOUR_MS, logs: i % 2, spans: 1 - (i % 2) }))
    const b = issueBuckets(rows, from, T)
    expect(b.starts.length).toBeLessThan(150)
    expect(b.series[0].total).toBe(24)
  })

  it('has a bar for a window shorter than an hour', () => {
    expect(stackTotals(issueBuckets([{ hour, logs: 3, spans: 0 }], T - 5 * 60_000, T))).toEqual([3])
  })
})

describe('issueIdentity', () => {
  it('is null for a row that is no error', () => {
    expect(issueIdentity('logs', { ts: '2026-12-01T10:00:00.000Z', severity_number: 9, body: 'x' }, 'p1')).toBeNull()
    expect(issueIdentity('spans', { ts: '2026-12-01T10:00:00.000Z', status: 'ERROR', events: null }, 'p1')).toBeNull()
  })
})

describe('deploysQuery', () => {
  const window = { from: 1, to: 2 }
  it('keeps to the issue’s environment when it has one', () => {
    const fields = (env: string | null) => deploysQuery({ service: 'api', env }, window).filters!.map((f) => f.field)
    expect(fields('production')).toEqual(['event_name', 'service', 'env'])
    expect(fields(null)).toEqual(['event_name', 'service'])
  })
})
