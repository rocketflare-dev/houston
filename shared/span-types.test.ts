import { describe, expect, it } from 'vitest'
import { CATEGORY_INFO, categoryBreakdown, coveredMs, SPAN_CATEGORIES, spanCategory, spanChips, spanSql, spanSuffix, splitAttributes } from './span-types.ts'

const span = (kind: string, attributes: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ kind, name: 'x', attributes, ...extra })

describe('spanCategory', () => {
  it('db: db.system.name or the legacy db.system, before anything else', () => {
    expect(spanCategory(span('CLIENT', { 'db.system.name': 'postgresql', 'db.operation.name': 'SELECT' }))).toBe('db')
    expect(spanCategory(span('CLIENT', { 'db.system': 'mysql' }))).toBe('db')
    expect(spanCategory(span('CLIENT', { 'db.system.name': 'postgresql', 'url.full': 'x', 'gen_ai.system': 'y' }))).toBe('db')
  })

  it('ai: any gen_ai.* key, whatever the kind', () => {
    expect(spanCategory(span('CLIENT', { 'gen_ai.request.model': 'm', 'http.request.method': 'POST' }))).toBe('ai')
    expect(spanCategory(span('INTERNAL', { 'gen_ai.operation.name': 'chat' }))).toBe('ai')
  })

  it('http-server: SERVER with a promoted http_* column or an http.* key', () => {
    expect(spanCategory(span('SERVER', {}, { http_method: 'GET' }))).toBe('http-server')
    expect(spanCategory(span('SERVER', { 'http.request.header.x': 'y' }))).toBe('http-server')
    expect(spanCategory(span('SERVER'))).toBe('internal')
  })

  it('http-client: CLIENT with HTTP or url.*', () => {
    expect(spanCategory(span('CLIENT', {}, { http_status: 200 }))).toBe('http-client')
    expect(spanCategory(span('CLIENT', { 'url.full': 'https://example.com/' }))).toBe('http-client')
  })

  it('messaging: messaging.* keys, or a CONSUMER / PRODUCER kind', () => {
    expect(spanCategory(span('CONSUMER', { 'messaging.destination.name': 'jobs' }))).toBe('messaging')
    expect(spanCategory(span('PRODUCER'))).toBe('messaging')
    expect(spanCategory(span('INTERNAL', { 'messaging.system': 'q' }))).toBe('messaging')
  })

  it('scheduled: faas.trigger=timer, faas.cron, cloudflare cron markers, or a root span named like a cron', () => {
    expect(spanCategory(span('INTERNAL', { 'faas.trigger': 'timer', 'faas.cron': '0 * * * *' }))).toBe('scheduled')
    expect(spanCategory(span('INTERNAL', { 'faas.cron': '0 * * * *' }))).toBe('scheduled')
    expect(spanCategory(span('INTERNAL', { 'cloudflare.handler_type': 'scheduled' }))).toBe('scheduled')
    expect(spanCategory(span('INTERNAL', {}, { name: 'cron */5 * * * *' }))).toBe('scheduled')
    expect(spanCategory(span('INTERNAL', {}, { name: 'cron */5 * * * *', parent_span_id: 'ab' }))).toBe('internal')
    expect(spanCategory(span('SERVER', {}, { name: 'cron tick', http_method: 'GET' }))).toBe('http-server')
  })

  it('rpc: rpc.* keys; internal otherwise', () => {
    expect(spanCategory(span('CLIENT', { 'rpc.system': 'grpc' }))).toBe('rpc')
    expect(spanCategory(span('INTERNAL', {}, { name: 'transaction' }))).toBe('internal')
    expect(spanCategory({ name: 'x' })).toBe('internal')
  })

  it('every category has its info and a one-character mark', () => {
    for (const c of SPAN_CATEGORIES) expect([...CATEGORY_INFO[c].mark]).toHaveLength(1)
  })
})

describe('spanSuffix', () => {
  it('db: the query summary unless the name is it, and never the SQL', () => {
    const s = span('CLIENT', { 'db.system.name': 'postgresql', 'db.query.summary': 'SELECT families', 'db.query.text': 'select * from families' }, { name: 'SELECT families' })
    expect(spanSuffix(s)).toEqual({ text: '' })
    expect(spanSuffix({ ...s, name: 'postgresql' }).text).toBe('SELECT families')
  })

  it('ai: model and in→out tokens', () => {
    const s = span('CLIENT', { 'gen_ai.request.model': 'model-a', 'gen_ai.usage.input_tokens': 1200, 'gen_ai.usage.output_tokens': 34 }, { name: 'chat' })
    expect(spanSuffix(s).text.split(' · ')).toEqual(['model-a', '1200→34 tok'])
  })

  it('http: the route (when the name lacks it) and the status', () => {
    expect(spanSuffix(span('SERVER', {}, { name: 'GET', http_route: '/a/:id', http_status: 404 })).text).toBe('/a/:id 404')
    expect(spanSuffix(span('SERVER', {}, { name: 'GET /a/:id', http_route: '/a/:id', http_status: 200 })).text).toBe('200')
  })
})

describe('spanSql', () => {
  const hash = '0123456789abcdef0123456789abcdef'
  it('the inline text, under either key, before the hash; else the hash; else nothing', () => {
    expect(spanSql(span('CLIENT', { 'db.query.text': 'select 1', 'houston.db.query_hash': hash }))).toEqual({ text: 'select 1' })
    expect(spanSql(span('CLIENT', { 'db.statement': 'select 2' }))).toEqual({ text: 'select 2' })
    expect(spanSql(span('CLIENT', { 'houston.db.query_hash': hash }))).toEqual({ hash })
    expect(spanSql(span('CLIENT', { 'houston.db.query_hash': 'nope' }))).toBeNull()
    expect(spanSql(span('CLIENT'))).toBeNull()
  })
})

describe('spanChips', () => {
  it('db: rows, duration and server, leaving out what is absent', () => {
    const chips = spanChips(span('CLIENT', { 'db.system.name': 'postgresql', 'db.response.returned_rows': 3 }, { duration_ns: 2e6 }))
    expect(chips.map((c) => c.label)).toEqual(['rows', 'duration', 'system'])
  })

  it('ai: model, provider, tokens, finish reasons, latency', () => {
    const chips = spanChips(span('CLIENT', { 'gen_ai.request.model': 'm', 'gen_ai.provider.name': 'p', 'gen_ai.usage.input_tokens': 5, 'gen_ai.usage.output_tokens': 6, 'gen_ai.response.finish_reasons': ['stop'] }, { duration_ns: 1e9 }))
    expect(chips.map((c) => c.label)).toEqual(['model', 'provider', 'input', 'output', 'finish', 'latency'])
    expect(chips.find((c) => c.label === 'finish')?.value).toBe('stop')
  })
})

describe('splitAttributes', () => {
  it('puts the type’s semconv keys first and keeps the query text out of both lists', () => {
    const { typed, rest } = splitAttributes(span('CLIENT', { 'db.system.name': 'pg', 'db.query.text': 'q', 'server.address': 'h', 'user.id': 'u' }))
    expect(typed.map(([k]) => k)).toEqual(['db.system.name', 'server.address'])
    expect(rest.map(([k]) => k)).toEqual(['user.id'])
    expect(splitAttributes(span('CLIENT', { 'db.system': 'pg', 'db.statement': 'q', 'houston.db.query_hash': 'h' })).typed.map(([k]) => k)).toEqual(['db.system', 'houston.db.query_hash'])
  })

  it('internal spans have no typed group', () => {
    expect(splitAttributes(span('INTERNAL', { a: 1 }))).toEqual({ typed: [], rest: [['a', 1]] })
  })
})

describe('categoryBreakdown', () => {
  it('counts spans and the time each category covers, overlaps once, largest first', () => {
    const db = span('CLIENT', { 'db.system.name': 'pg' })
    const out = categoryBreakdown(
      [
        { span: span('SERVER', {}, { http_method: 'GET' }), offset: 0, duration: 100 },
        { span: db, offset: 10, duration: 20 },
        { span: db, offset: 20, duration: 20 },
        { span: db, offset: 60, duration: 10 },
      ],
      100,
    )
    expect(out).toEqual([
      { category: 'http-server', count: 1, ms: 100, share: 1 },
      { category: 'db', count: 3, ms: 40, share: 0.4 },
    ])
  })

  it('coveredMs is the union length', () => {
    expect(coveredMs([[0, 10], [5, 15], [20, 25], [21, 22]])).toBe(20)
    expect(coveredMs([])).toBe(0)
  })
})
