import { describe, expect, it } from 'vitest'
import { AGG_FNS, COLUMNS, OPS } from '../../../shared/query/ast'
import { buildMessages, buildQueryTool, localMidnight, localTime, toolSchema, type PromptInput } from './prompt'

const NOW = Date.UTC(2026, 10, 28, 14, 30)
const base: PromptInput = {
  question: 'errors from checkout',
  now: NOW,
  timeZone: 'America/New_York',
  facets: [
    { signal: 'logs', field: 'service', values: [{ value: 'checkout', count: 120 }, { value: 'payments', count: 40 }] },
    { signal: 'spans', field: 'status', values: [{ value: 'ERROR', count: 3 }] },
  ],
  keys: [{ signal: 'logs', keys: ['attr.error.type', 'res.k8s.pod.name'] }],
}
const system = (i: PromptInput) => buildMessages(i)[0].content

describe('buildMessages', () => {
  it('is a system prompt and the question', () => {
    const m = buildMessages(base)
    expect(m.map((x) => x.role)).toEqual(['system', 'user'])
    expect(m[1].content).toBe('errors from checkout')
  })

  it('lists every field of both signals with its type when no signal is given', () => {
    const s = system(base)
    for (const sig of ['logs', 'spans'] as const) for (const [f, kind] of Object.entries(COLUMNS[sig])) expect(s).toContain(`- ${f} (${kind})`)
  })

  it('lists only the page signal when one is given', () => {
    const s = system({ ...base, signal: 'logs' })
    expect(s).toContain('- severity (string)')
    expect(s).not.toContain('- duration_ns (number)')
    expect(s).not.toContain('spans.status')
  })

  it('names the promoted aliases and their columns', () => {
    const s = system(base)
    expect(s).toContain('attr.http.route → http_route')
    expect(s).toContain('res.service.name → service')
    expect(s).toContain('attr.http.status_code → http_status')
  })

  it('includes top values and recent attribute keys', () => {
    const s = system(base)
    expect(s).toContain('logs.service: "checkout" ×120, "payments" ×40')
    expect(s).toContain('spans.status: "ERROR" ×3')
    expect(s).toContain('attr.error.type, res.k8s.pod.name')
  })

  it('gives now in UTC and in the user’s zone', () => {
    const s = system(base)
    expect(s).toContain(new Date(NOW).toISOString())
    expect(s).toContain('America/New_York, UTC-05:00')
    expect(localTime(NOW, 'Not/AZone')).toContain('UTC, UTC+00:00')
  })

  it('includes the current query with absolute ends as ISO, and the default range from it', () => {
    const current = { signal: 'logs' as const, timeRange: { from: NOW - 3600_000, to: NOW }, filters: [{ field: 'service', op: 'eq' as const, value: 'checkout' }], limit: 200 }
    const s = system({ ...base, current })
    expect(s).toContain('"service","op":"eq","value":"checkout"')
    expect(s).toContain(new Date(NOW - 3600_000).toISOString())
    expect(s).not.toContain('"limit"')
    expect(s).toContain(`No time mentioned: {"from":"${new Date(NOW - 3600_000).toISOString()}"`)
  })

  it('defaults to the page range, else an hour', () => {
    expect(system({ ...base, timeRange: { last: '6h' } })).toContain('No time mentioned: {"last":"6h"}')
    expect(system(base)).toContain('No time mentioned: {"last":"1h"}')
  })

  it('holds nothing about the project, user or server', () => {
    const s = JSON.stringify(buildMessages({ ...base, current: { signal: 'logs', timeRange: { last: '1h' }, filters: [] } }))
    for (const secret of ['project_id', 'p1', 'a@example.com', 'token', 'BASIN', 'CF_ACCOUNT', 'hs_', 'SELECT']) expect(s).not.toContain(secret)
  })
})

describe('build_query tool', () => {
  it('derives its schema from the AST: same ops and fns, logs or spans', () => {
    const s = toolSchema() as { properties: Record<string, any>; required: string[]; additionalProperties: boolean }
    expect(s.properties.signal.enum).toEqual(['logs', 'spans'])
    expect(s.properties.filters.items.properties.op.enum).toEqual([...OPS])
    expect(s.properties.agg.anyOf.find((x: { type: string }) => x.type === 'object').properties.fn.enum).toEqual([...AGG_FNS])
    expect(s.additionalProperties).toBe(false)
    expect(JSON.stringify(s)).not.toContain('"pattern"')
    expect(JSON.stringify(s)).not.toContain('$schema')
  })

  it('requires every property, so models set none explicitly', () => {
    const s = toolSchema() as { properties: Record<string, unknown>; required: string[] }
    expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort())
    expect(Object.keys(s.properties)).not.toContain('limit')
  })

  it('has a nullable unanswerable reason', () => {
    const s = toolSchema() as { properties: Record<string, { anyOf?: { type: string }[] }> }
    expect(s.properties.unanswerable.anyOf?.map((x) => x.type).sort()).toEqual(['null', 'string'])
  })

  it('is named build_query', () => {
    expect(buildQueryTool().name).toBe('build_query')
  })
})

describe('localMidnight', () => {
  it('gives the start of today and yesterday in the zone, with its offset', () => {
    // 14:30 UTC = 09:30 in New York (UTC-5 in November)
    expect(localMidnight(NOW, 'America/New_York', 0)).toBe('2026-11-28T00:00:00-05:00')
    expect(localMidnight(NOW, 'America/New_York', 1)).toBe('2026-11-27T00:00:00-05:00')
    expect(localMidnight(NOW, 'Asia/Kolkata', 0)).toBe('2026-11-28T00:00:00+05:30')
    // 04:00 UTC on 28 Nov is still the 27th in Los Angeles
    expect(localMidnight(Date.UTC(2026, 10, 28, 4), 'America/Los_Angeles', 0)).toBe('2026-11-27T00:00:00-08:00')
  })

  it('takes the offset at that midnight across a DST change', () => {
    // 2 Nov 2026 12:00 UTC: New York is on EST (-05:00); 1 Nov began on EDT (-04:00)
    expect(localMidnight(Date.UTC(2026, 10, 2, 12), 'America/New_York', 1)).toBe('2026-11-01T00:00:00-04:00')
  })

  it('is in the prompt', () => {
    expect(system(base)).toContain('Today began 2026-11-28T00:00:00-05:00; yesterday began 2026-11-27T00:00:00-05:00')
  })
})
