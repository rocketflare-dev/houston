import { describe, expect, it } from 'vitest'
import { querySchema } from './ast.ts'
import { addFilter, aggQuery, EXPLORER_KEYS, explorerHref, legacyExplorerRedirect, parseTraceSearch, rootsWindow, tailHref, traceHref, tailSearch, decodeFilter, defaultState, encodeFilter, histogramQuery, parseState, parseValueInput, ROOT_FILTER, rowsQuery, stateFromQuery, stateToSearch, valueFilter, type ExplorerState } from './url.ts'
import { rangeFromSearch } from './range.ts'

describe('URL ↔ state', () => {
  it('round trips every part of the state', () => {
    const st: ExplorerState = {
      project: 'demo',
      signal: 'spans',
      range: { from: 1_700_000_000_000, to: 1_700_000_900_000 },
      filters: [
        { field: 'service', op: 'eq', value: 'api' },
        { field: 'http_status', op: 'gte', value: 500 },
        { field: 'attr.user.id', op: 'in', value: ['a~b', 'c'] },
        { field: 'parent_span_id', op: 'exists', value: false },
      ],
      search: 'timeout',
      agg: { fn: 'p95', field: 'duration_ns' },
      groupBy: ['service', 'attr.http.route'],
      allSpans: true,
      columns: ['ts', 'name', 'attr.user.id', '@attrs'],
    }
    expect(parseState(stateToSearch(st))).toEqual(st)
    expect(parseState(stateToSearch({ ...defaultState(), range: { last: '1h' } }))).toEqual({ ...defaultState(), range: { last: '1h' } })
  })

  it('defaults stay out of the URL', () => {
    expect(stateToSearch(defaultState())).toBe('last=15m')
    expect(stateToSearch(defaultState('spans'), 'spans')).toBe('last=15m')
  })

  it('drops what does not parse instead of throwing', () => {
    const st = parseState('signal=metrics&last=99y&from=5&f=nope~eq~1&f=service~zz~1&f=service~eq~{bad&f=service~eq~{"a":1}&f=service&agg=median&by=ts%27,x&project=Bad%20Slug&cols=nope,,')
    expect(st).toEqual(defaultState())
    expect(parseState('agg=count&by=service,nope').groupBy).toEqual(['service'])
    expect(parseState('from=2000&to=1000').range).toEqual({ last: '15m' })
  })

  it('a filter value keeps its JSON type and may contain the separator', () => {
    const f = { field: 'body', op: 'contains' as const, value: 'a~b~"c"' }
    expect(decodeFilter(encodeFilter(f), 'logs')).toEqual(f)
    expect(decodeFilter('http_status~eq~500', 'logs')).toEqual({ field: 'http_status', op: 'eq', value: 500 })
    expect(decodeFilter('trace_id~exists~', 'logs')).toEqual({ field: 'trace_id', op: 'exists' })
  })
})

describe('queries from state', () => {
  const st: ExplorerState = { ...defaultState('spans'), filters: [{ field: 'service', op: 'eq', value: 'api' }], search: 'GET' }

  it('every query a state makes passes the AST schema', () => {
    for (const q of [rowsQuery(st), rowsQuery(st, { roots: true }), histogramQuery(st), histogramQuery({ ...st, agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['service'] }), aggQuery({ ...st, agg: { fn: 'count' }, groupBy: ['service'] })])
      expect(querySchema.safeParse(q).success).toBe(true)
  })

  it('traces: root spans unless every span is asked for', () => {
    expect(rowsQuery(st, { roots: true }).filters).toContainEqual(ROOT_FILTER)
    expect(rowsQuery({ ...st, allSpans: true }, { roots: true }).filters).not.toContainEqual(ROOT_FILTER)
  })

  it('the histogram stacks by severity (logs) or status (spans); aggregate mode by the first group', () => {
    expect(histogramQuery(defaultState()).groupBy).toEqual(['severity'])
    expect(histogramQuery(st).groupBy).toEqual(['status'])
    expect(histogramQuery({ ...st, agg: { fn: 'avg', field: 'duration_ns' }, groupBy: ['service', 'name'] })).toMatchObject({ agg: { fn: 'avg', field: 'duration_ns' }, groupBy: ['service'] })
  })

  it('a saved query opens as the state it was saved from', () => {
    const q = aggQuery({ ...st, agg: { fn: 'count' }, groupBy: ['service'] })
    expect(stateFromQuery(q, 'demo')).toMatchObject({ project: 'demo', signal: 'spans', filters: st.filters, search: 'GET', agg: { fn: 'count' }, groupBy: ['service'] })
  })
})

describe('filter helpers', () => {
  it('filter by / exclude a value, absent values become exists', () => {
    expect(valueFilter('http_status', 500)).toEqual({ field: 'http_status', op: 'eq', value: 500 })
    expect(valueFilter('service', 'api', true)).toEqual({ field: 'service', op: 'neq', value: 'api' })
    expect(valueFilter('attr.k', null)).toEqual({ field: 'attr.k', op: 'exists', value: false })
    expect(valueFilter('attr.k', null, true)).toEqual({ field: 'attr.k', op: 'exists', value: true })
  })

  it('adding replaces the same field and op', () => {
    const fs = addFilter([{ field: 'service', op: 'eq', value: 'a' }, { field: 'service', op: 'neq', value: 'b' }], { field: 'service', op: 'eq', value: 'c' })
    expect(fs).toEqual([{ field: 'service', op: 'neq', value: 'b' }, { field: 'service', op: 'eq', value: 'c' }])
  })

  it('typed values follow the field kind; attributes guess, quotes force a string', () => {
    expect(parseValueInput('500', 'number', 'gte')).toBe(500)
    expect(parseValueInput('abc', 'number', 'eq')).toBeNull()
    expect(parseValueInput('500', 'string', 'eq')).toBe('500')
    expect(parseValueInput('42', 'json', 'eq')).toBe(42)
    expect(parseValueInput('"42"', 'json', 'eq')).toBe('42')
    expect(parseValueInput('true', 'json', 'eq')).toBe(true)
    expect(parseValueInput('a, b ,c', 'string', 'in')).toEqual(['a', 'b', 'c'])
    expect(parseValueInput('', 'string', 'eq')).toBeNull()
    expect(parseValueInput('', 'string', 'exists')).toBe(true)
    expect(parseValueInput('2026-11-28', 'timestamp', 'gt')).toBeNull()
  })
})

describe('Explorer ⇄ Tail', () => {
  const st: ExplorerState = {
    ...defaultState('spans'),
    project: 'demo',
    range: { last: '1h' },
    filters: [{ field: 'service', op: 'eq', value: 'api' }],
    search: 'GET',
    agg: { fn: 'count' },
    groupBy: ['service'],
  }

  it('the tail keeps the project, signal, filters and search, and drops the range and aggregate', () => {
    const back = parseState(new URL(tailHref(st), 'http://x').search, 'logs')
    expect(back).toEqual({ ...defaultState('spans'), project: 'demo', filters: st.filters, search: 'GET' })
    expect(tailSearch(defaultState())).toBe('')
    expect(tailHref(defaultState())).toBe('/tail')
  })

  it('the explorer link opens the same filters and leaves the range to the remembered one', () => {
    const href = explorerHref({ project: 'demo', signal: 'spans', filters: st.filters, search: 'GET' })
    expect(href.startsWith('/explorer?')).toBe(true)
    const q = href.slice(href.indexOf('?'))
    expect(rangeFromSearch(q)).toBeNull()
    expect(parseState(q)).toEqual({ ...defaultState('spans'), project: 'demo', filters: st.filters, search: 'GET' })
  })
})

describe('legacyExplorerRedirect', () => {
  it('sends an old /?<explorer state> link to /explorer with the same query', () => {
    const search = '?' + stateToSearch({ ...defaultState('spans'), project: 'demo', search: 'GET' })
    const to = legacyExplorerRedirect(search)!
    expect(to.startsWith('/explorer?')).toBe(true)
    expect(parseState(to.slice(to.indexOf('?')))).toEqual(parseState(search))
  })

  it('takes any one Explorer key', () => {
    for (const k of EXPLORER_KEYS) expect(legacyExplorerRedirect(`?${k}=x`), k).toBe(`/explorer?${k}=x`)
  })

  it('leaves plain Home alone', () => {
    expect(legacyExplorerRedirect('')).toBeNull()
    expect(legacyExplorerRedirect('?utm=1')).toBeNull()
  })
})

describe('trace links', () => {
  const T = '2026-11-28T12:00:00.250Z'
  const ms = Date.parse(T)

  it('a root span link carries its ts and duration; a child span or log only its ts', () => {
    const root = new URLSearchParams(traceHref('t1', { ts: T, duration_ns: 1_500_200, span_id: 's1' }, 'demo').split('?')[1])
    expect(Object.fromEntries(root)).toEqual({ project: 'demo', ts: String(ms), dur: '2' })
    const child = new URLSearchParams(traceHref('t1', { ts: T, duration_ns: 5, parent_span_id: 'p', span_id: 's2' }, null, { span: true }).split('?')[1])
    expect(Object.fromEntries(child)).toEqual({ ts: String(ms), span: 's2' })
    const log = new URLSearchParams(traceHref('t1', { ts: ms, span_id: 's3' }, null).split('?')[1])
    expect(Object.fromEntries(log)).toEqual({ ts: String(ms) })
  })

  it('reads the hint, the duration (only with a hint) and the span; anything else is dropped', () => {
    expect(parseTraceSearch(`ts=${ms}&dur=2&span=s1`)).toEqual({ ts: ms, durMs: 2, span: 's1' })
    expect(parseTraceSearch(`ts=${ms}`)).toEqual({ ts: ms, span: null })
    expect(parseTraceSearch('dur=2')).toEqual({ ts: null, span: null })
    expect(parseTraceSearch(`ts=soon&dur=-1`)).toEqual({ ts: null, span: null })
    expect(parseTraceSearch(`ts=${ms}&dur=x`)).toEqual({ ts: ms, span: null })
  })

  it('the roots window: the earliest root ts to the latest root end, whole ms', () => {
    const rows = [
      { ts: '2026-11-28T12:00:10.000Z', duration_ns: 2_000_000_000 },
      { ts: T, duration_ns: 100_000 },
      { ts: '2026-11-28T12:00:05.000Z', duration_ns: 30_000_000_400 },
    ]
    expect(rootsWindow(rows)).toEqual({ from: ms, to: Date.parse('2026-11-28T12:00:35.001Z') })
    expect(rootsWindow([{ ts: T }])).toEqual({ from: ms, to: ms + 1 })
    expect(rootsWindow([{ ts: 'nope' }])).toBeNull()
    expect(rootsWindow([])).toBeNull()
  })
})
