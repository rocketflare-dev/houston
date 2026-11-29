import { describe, expect, it } from 'vitest'
import { querySchema, type Filter, type Signal } from './ast.ts'
import { cliCommand, CliSyntaxError, formatFilter, isFilterArg, parseAgg, parseFieldList, parseFilterArg, parseFilters, parseTimeRange } from './cli-filters.ts'

describe('parseFilterArg', () => {
  it('maps each operator to the AST op', () => {
    expect(parseFilterArg('logs', 'service=api')).toEqual({ field: 'service', op: 'eq', value: 'api' })
    expect(parseFilterArg('logs', 'service!=api')).toEqual({ field: 'service', op: 'neq', value: 'api' })
    expect(parseFilterArg('logs', 'severity_number>=17')).toEqual({ field: 'severity_number', op: 'gte', value: 17 })
    expect(parseFilterArg('logs', 'severity_number<9')).toEqual({ field: 'severity_number', op: 'lt', value: 9 })
    expect(parseFilterArg('logs', 'body~timeout')).toEqual({ field: 'body', op: 'contains', value: 'timeout' })
    expect(parseFilterArg('logs', 'service^check')).toEqual({ field: 'service', op: 'starts_with', value: 'check' })
    expect(parseFilterArg('logs', 'trace_id?')).toEqual({ field: 'trace_id', op: 'exists' })
    expect(parseFilterArg('spans', 'parent_span_id!?')).toEqual({ field: 'parent_span_id', op: 'exists', value: false })
  })

  it('turns comma lists into in / not_in, unless quoted', () => {
    expect(parseFilterArg('logs', 'severity=ERROR,FATAL')).toEqual({ field: 'severity', op: 'in', value: ['ERROR', 'FATAL'] })
    expect(parseFilterArg('spans', 'http_status!=200,204')).toEqual({ field: 'http_status', op: 'not_in', value: [200, 204] })
    expect(parseFilterArg('logs', 'body="a, b"')).toEqual({ field: 'body', op: 'eq', value: 'a, b' })
  })

  it('types values by field: numbers on number columns, attributes by the text', () => {
    expect(parseFilterArg('spans', 'http_status>=500')).toMatchObject({ value: 500 })
    expect(parseFilterArg('logs', 'attr.retries=3')).toMatchObject({ value: 3 })
    expect(parseFilterArg('logs', 'attr.cached=true')).toMatchObject({ value: true })
    expect(parseFilterArg('logs', 'attr.code="42"')).toMatchObject({ value: '42' })
    expect(parseFilterArg('logs', 'attr.user=alice')).toMatchObject({ value: 'alice' })
    expect(() => parseFilterArg('spans', 'http_status=abc')).toThrow(CliSyntaxError)
  })

  it('takes units on duration_ns', () => {
    expect(parseFilterArg('spans', 'duration_ns>250ms')).toEqual({ field: 'duration_ns', op: 'gt', value: 250_000_000 })
    expect(parseFilterArg('spans', 'duration_ns<=1.5s')).toMatchObject({ value: 1_500_000_000 })
    expect(parseFilterArg('spans', 'duration_ns>1000')).toMatchObject({ value: 1000 })
    expect(() => parseFilterArg('spans', 'duration_ns>soon')).toThrow(/duration/)
  })

  it('takes RFC3339 times on ts', () => {
    expect(parseFilterArg('logs', 'ts>2026-01-02T03:04:05Z')).toMatchObject({ op: 'gt', value: '2026-01-02T03:04:05Z' })
    expect(() => parseFilterArg('logs', 'ts>yesterday')).toThrow(CliSyntaxError)
  })

  it('refuses unknown fields, bad syntax and ops a field does not take', () => {
    expect(() => parseFilterArg('logs', 'nope=1')).toThrow(/unknown field "nope"/)
    expect(() => parseFilterArg('logs', 'just words')).toThrow(/not a filter/)
    expect(() => parseFilterArg('spans', 'http_status~5')).toThrow(CliSyntaxError)
    expect(() => parseFilterArg('logs', 'trace_id?x')).toThrow(/no value/)
  })

  it('keeps promoted aliases, which querySchema turns into their column', () => {
    const f = parseFilters('spans', ['attr.http.route=/checkout'])
    expect(querySchema.parse({ signal: 'spans', timeRange: { last: '1h' }, filters: f }).filters).toEqual([{ field: 'http_route', op: 'eq', value: '/checkout' }])
  })

  it('tells filters from free words', () => {
    expect(isFilterArg('service=api')).toBe(true)
    expect(isFilterArg('timeout')).toBe(false)
  })
})

describe('formatFilter', () => {
  it('round-trips through parseFilterArg', () => {
    const cases: [Signal, Filter][] = [
      ['logs', { field: 'service', op: 'eq', value: 'api' }],
      ['logs', { field: 'severity', op: 'in', value: ['ERROR', 'FATAL'] }],
      ['spans', { field: 'http_status', op: 'gte', value: 500 }],
      ['logs', { field: 'body', op: 'contains', value: 'connection reset' }],
      ['logs', { field: 'attr.code', op: 'eq', value: '42' }],
      ['logs', { field: 'body', op: 'eq', value: 'a, b' }],
      ['spans', { field: 'parent_span_id', op: 'exists', value: false }],
    ]
    for (const [signal, f] of cases) {
      const text = formatFilter(f)
      const unquoted = text.startsWith("'") ? text.slice(1, -1).replace(/'\\''/g, "'") : text
      expect(parseFilterArg(signal, unquoted), text).toEqual(f)
    }
  })

  it('quotes for the shell only when needed', () => {
    expect(formatFilter({ field: 'service', op: 'eq', value: 'api' })).toBe('service=api')
    expect(formatFilter({ field: 'http_status', op: 'gt', value: 499 })).toBe("'http_status>499'")
  })
})

describe('parseTimeRange', () => {
  const now = 1_800_000_000_000
  it('defaults to the last 15 minutes and takes --since', () => {
    expect(parseTimeRange({}, now)).toEqual({ last: '15m' })
    expect(parseTimeRange({ since: '2h' }, now)).toEqual({ last: '2h' })
    expect(() => parseTimeRange({ since: '45d' }, now)).toThrow(/30d/)
    expect(() => parseTimeRange({ since: 'soon' }, now)).toThrow(CliSyntaxError)
  })

  it('takes --from/--to as epoch ms, ISO or a duration ago', () => {
    expect(parseTimeRange({ from: '2h', to: '1h' }, now)).toEqual({ from: now - 7_200_000, to: now - 3_600_000 })
    expect(parseTimeRange({ from: '2027-01-15T07:00:00Z' }, now)).toEqual({ from: Date.parse('2027-01-15T07:00:00Z'), to: now })
    expect(parseTimeRange({ from: String(now - 1000), to: String(now) }, now)).toEqual({ from: now - 1000, to: now })
    expect(() => parseTimeRange({ from: '1h', to: '2h' }, now)).toThrow(/after/)
    expect(() => parseTimeRange({ since: '1h', from: '2h' }, now)).toThrow(/not both/)
  })
})

describe('parseAgg and parseFieldList', () => {
  it('reads fn[:field] and checks the field', () => {
    expect(parseAgg('spans', 'p95:duration_ns')).toEqual({ fn: 'p95', field: 'duration_ns' })
    expect(parseAgg('logs', 'count')).toEqual({ fn: 'count' })
    expect(() => parseAgg('logs', 'median:x')).toThrow(/not an aggregate/)
    expect(() => parseAgg('logs', 'max:nope')).toThrow(/unknown field/)
  })
  it('splits and checks a field list', () => {
    expect(parseFieldList('spans', 'service, http_route')).toEqual(['service', 'http_route'])
    expect(parseFieldList('spans', undefined)).toEqual([])
    expect(() => parseFieldList('spans', 'service,bogus')).toThrow(/bogus/)
  })
})

describe('cliCommand', () => {
  it('writes the command for an events query and an aggregate', () => {
    expect(cliCommand({ signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'severity', op: 'in', value: ['ERROR', 'FATAL'] }], search: 'time out' })).toBe(
      "houston logs severity=ERROR,FATAL --search 'time out' --since 1h",
    )
    expect(cliCommand({ signal: 'spans', timeRange: { from: 0, to: 60_000 }, filters: [{ field: 'http_status', op: 'gte', value: 500 }], agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['service'], limit: 20 })).toBe(
      "houston agg p95:duration_ns 'http_status>=500' --signal spans --from 1970-01-01T00:00:00.000Z --to 1970-01-01T00:01:00.000Z --by service --limit 20",
    )
    expect(cliCommand({ signal: 'logs', timeRange: { last: '15m' }, agg: { fn: 'count' }, groupBy: ['service'] })).toBe('houston count --since 15m --by service')
  })
})
