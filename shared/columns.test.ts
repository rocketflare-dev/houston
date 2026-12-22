import { describe, expect, it } from 'vitest'
import { addableColumns, ATTRS, attrSummary, cellValue, cleanColumns, columnLabel, DEFAULT_COLUMNS, DOMAIN, isDefaultColumns, MAX_COLUMNS, moveColumn, parseColsParam, parseStoredColumns, parseStoredWidths, PATH, storeColumns, storeWidths, visibleColumns, colsParam } from './columns.ts'

describe('column spec', () => {
  it('defaults lead with time and end with the attribute summary', () => {
    for (const s of ['logs', 'spans'] as const) {
      expect(DEFAULT_COLUMNS[s][0]).toBe('ts')
      expect(DEFAULT_COLUMNS[s].at(-1)).toBe(ATTRS)
      expect(cleanColumns(s, DEFAULT_COLUMNS[s])).toEqual(DEFAULT_COLUMNS[s])
    }
    expect(DEFAULT_COLUMNS.spans).toContain('duration_ns')
  })

  it('cleans: canonical ids, unknown and duplicate ids dropped, capped', () => {
    expect(cleanColumns('logs', ['ts', 'attr.http.route', 'http_route', 'nope', 7, 'attr.user.id', 'res.host.name', 'res.k8s.pod'])).toEqual(['ts', 'http_route', 'attr.user.id', 'host', 'res.k8s.pod'])
    expect(cleanColumns('logs', ['duration_ns'])).toBeNull()
    expect(cleanColumns('spans', 'ts')).toBeNull()
    expect(cleanColumns('logs', [])).toBeNull()
    expect(cleanColumns('logs', Array.from({ length: 40 }, (_, i) => `attr.k${i}`))).toHaveLength(MAX_COLUMNS)
  })

  it('round trips through ?cols=', () => {
    const cols = ['ts', 'attr.user.id', ATTRS]
    expect(parseColsParam('logs', colsParam(cols))).toEqual(cols)
    expect(parseColsParam('logs', null)).toBeNull()
    expect(parseColsParam('logs', 'bogus,,')).toBeNull()
  })

  it('labels the usual columns and leaves the rest as their field', () => {
    expect(columnLabel('logs', 'http_status')).not.toBe(columnLabel('spans', 'http_status'))
    expect(columnLabel('logs', 'attr.user.id')).toBe('attr.user.id')
  })

  it('moves and offers columns', () => {
    expect(moveColumn(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c'])
    expect(moveColumn(['a', 'b', 'c'], 0, -1)).toEqual(['a', 'b', 'c'])
    expect(moveColumn(['a', 'b', 'c'], 2, 1)).toEqual(['a', 'b', 'c'])
    const add = addableColumns('logs', ['ts', 'body', 'attr.http.route', 'attr.user.id'], ['ts', ATTRS])
    expect(add).toEqual(['body', 'http_route', 'attr.user.id'])
  })
})

describe('the stored choices', () => {
  it('round trips per signal', () => {
    const c = { logs: ['ts', 'body'], spans: ['ts', 'name', 'attr.db.system'] }
    expect(parseStoredColumns(storeColumns(c))).toEqual(c)
  })

  it('falls back per signal on missing, broken or old values', () => {
    for (const raw of [null, '', '{', '[]', '"x"', '{"logs":["ts"]}', '{"v":3,"logs":["ts"]}'])
      expect(parseStoredColumns(raw)).toEqual({ logs: [...DEFAULT_COLUMNS.logs], spans: [...DEFAULT_COLUMNS.spans] })
    const half = parseStoredColumns('{"v":1,"logs":["ts","body"],"spans":["nope"]}')
    expect(half.logs).toEqual(['ts', 'body'])
    expect(isDefaultColumns('spans', half.spans)).toBe(true)
  })

  it('moves v1 spans defaults to the current ones, and keeps a later removal of Domain and Path', () => {
    const old = DEFAULT_COLUMNS.spans.filter((c) => c !== PATH && c !== DOMAIN)
    expect(parseStoredColumns(JSON.stringify({ v: 1, logs: ['ts'], spans: old })).spans).toEqual(DEFAULT_COLUMNS.spans)
    expect(parseStoredColumns(storeColumns({ logs: ['ts'], spans: old })).spans).toEqual(old)
  })

  it('leaves a signal on its defaults out of the stored form', () => {
    expect(JSON.parse(storeColumns({ logs: ['ts'], spans: [...DEFAULT_COLUMNS.spans] }))).not.toHaveProperty('spans')
  })
})

describe('the stored widths', () => {
  it('round trips, clamps, and drops what is not a column or a number', () => {
    const w = { logs: { body: 300 }, spans: { [PATH]: 220 } }
    expect(parseStoredWidths(storeWidths(w))).toEqual(w)
    expect(parseStoredWidths('{"v":1,"logs":{"ts":1,"nope":90,"body":"9"},"spans":7}')).toEqual({ logs: { ts: 40 }, spans: {} })
    for (const raw of [null, '', '{', '[]', 'null', '{"logs":{"ts":90}}']) expect(parseStoredWidths(raw)).toEqual({ logs: {}, spans: {} })
  })
})

describe('cells', () => {
  const row = { ts: 1, http_method: 'GET', attributes: { 'user.id': 'u1', count: 3, nested: { a: 1 }, none: null }, resource: { 'k8s.pod': 'h1' } }

  it('reads columns, attributes and resource keys (json strings too)', () => {
    expect(cellValue(row, 'http_method')).toBe('GET')
    expect(cellValue(row, 'attr.user.id')).toBe('u1')
    expect(cellValue(row, 'res.k8s.pod')).toBe('h1')
    expect(cellValue({ attributes: '{"a":1}' }, 'attr.a')).toBe(1)
    expect(cellValue({ attributes: 'not json' }, 'attr.a')).toBeUndefined()
  })

  it('summarises attributes as sorted key=value pairs, skipping nulls and shown keys, capped', () => {
    expect(attrSummary(row)).toBe('count=3 nested={"a":1} user.id=u1')
    expect(attrSummary(row, { skip: new Set(['user.id']) })).toBe('count=3 nested={"a":1}')
    expect(attrSummary(row, { max: 7 })).toHaveLength(7)
    expect(attrSummary({})).toBe('')
  })

  it('hides empty default columns, keeps the rest', () => {
    const rows = [{ ts: 1, body: 'x', http_status: 200 }]
    expect(visibleColumns(DEFAULT_COLUMNS.logs, rows)).toEqual(['ts', 'severity', 'service', 'http_status', 'body'])
    expect(visibleColumns(['ts', 'attr.user.id'], rows)).toEqual(['ts', 'attr.user.id'])
    expect(visibleColumns(DEFAULT_COLUMNS.logs, [{ attributes: { a: 1 } }])).toContain(ATTRS)
    // a domain and path fill their columns, not the summary
    const span = visibleColumns(DEFAULT_COLUMNS.spans, [{ attributes: { 'server.address': 'shop.example.com', 'url.path': '/cart' } }])
    expect(span).toEqual([...DEFAULT_COLUMNS.spans].filter((c) => !c.startsWith('http_') && c !== ATTRS))
    expect(span).not.toContain(ATTRS)
  })
})
