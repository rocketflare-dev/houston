import { describe, expect, it } from 'vitest'
import { SERIES_COUNT } from './colors.ts'
import type { LlmBucket, LlmModel, LlmRow, LlmStats } from './llm-usage.ts'
import { callFilters, callsOf, DEFAULT_LLM_VIEW, groupsOf, llmBy, llmHistogram, llmHref, llmSort, matchesGroup, modelId, modelSeries, narrowLlm, openGroup, parseLlmView, partsOf, pricesOf, projectOf, sortGroups, usageAnswer, withLlmView, type LlmView } from './llm-view.ts'
import { querySchema } from './query/ast.ts'
import { CliSyntaxError } from './query/cli-filters.ts'
import type { LlmUsageResponse } from './query/responses.ts'
import { decodeFilter, encodeFilter } from './query/url.ts'

const stats = (o: Partial<LlmStats> = {}): LlmStats => ({
  calls: 1, errors: 0, truncated: 0, noUsage: 0, traces: 1, totalNs: 1e9, p50Ns: 1e9, p95Ns: 1e9, maxNs: 1e9,
  tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }, cost: 0.5, unpriced: { calls: 0, tokens: 0 }, slowest: null, ...o,
})
const shop = { slug: 'shop', name: 'Shop' }
const blog = { slug: 'blog', name: 'Blog' }
const model = (name: string | null, o: Partial<LlmModel> = {}): LlmModel => ({ ...stats(), provider: 'example-ai', model: name, projects: [{ ...stats(), project: shop }], billed: [], ...o })
const row = (o: Partial<LlmRow> = {}): LlmRow => ({ ...stats(), project: shop, provider: 'example-ai', model: 'a', operation: 'chat', path: 'GET /a', service: 'web', agent: null, ...o })
const unpriced = { cost: null, unpriced: { calls: 1, tokens: 150 } }

describe('the view in the URL', () => {
  it('reads back what it writes, and keeps the rest of the query string', () => {
    const view: LlmView = { by: 'path', chart: 'tokens', sort: 'name', reverse: true, q: 'a & b', open: 'GET /a?b=1', in: 'shop' }
    const search = withLlmView('?project=shop&last=1h', view)
    expect(parseLlmView(search)).toEqual(view)
    expect(new URLSearchParams(search).get('project')).toBe('shop')
    expect(withLlmView(search, DEFAULT_LLM_VIEW)).toBe('project=shop&last=1h')
  })
  it('gives defaults for what doesn’t parse', () => {
    expect(parseLlmView('?by=agent&chart=pie&sort=-odd&open=')).toEqual(DEFAULT_LLM_VIEW)
  })
  it('closes the drawer when the grouping changes, and only then', () => {
    expect(parseLlmView(withLlmView('open=x&chart=calls', { by: 'service' }))).toMatchObject({ by: 'service', open: null, chart: 'calls' })
    expect(parseLlmView(withLlmView('open=x', { by: 'model', sort: 'p95' })).open).toBe('x')
  })
  it('groups by project with every project only', () => {
    expect(parseLlmView('project=*&by=project&open=shop')).toMatchObject({ by: 'project', open: 'shop' })
    expect(parseLlmView('project=shop&by=project&open=shop')).toMatchObject({ by: 'model', open: null })
  })
  it('opens a path of its own project only, a model of any', () => {
    const at = (search: string, scope: string) => openGroup(parseLlmView(`project=${scope}&${search}`), scope)
    expect(at('by=path&open=GET /a&in=shop', '*')).toEqual({ slug: 'shop', id: 'GET /a', key: 'shop/GET /a' })
    expect(at('by=path&open=GET /a', '*')).toBeNull()
    expect(at('by=path&open=GET /a&in=shop', 'blog')).toBeNull()
    expect(at('by=path&open=GET /a', 'blog')!.slug).toBe('blog')
    expect(at('open=x~a', '*')).toMatchObject({ slug: null, id: 'x~a' })
    expect(at('by=project&open=shop', '*')).toMatchObject({ slug: 'shop' })
  })
  it('narrows to a project with what still makes sense there', () => {
    const rest = 'last=1h&chart=calls'
    expect(parseLlmView(narrowLlm(`project=*&${rest}&by=path&open=GET /a&in=shop`, 'shop'))).toMatchObject({ by: 'path', open: 'GET /a', in: null, chart: 'calls' })
    expect(parseLlmView(narrowLlm(`project=*&${rest}&by=path&open=GET /a&in=shop`, 'blog'))).toMatchObject({ by: 'path', open: null })
    expect(narrowLlm(`project=*&${rest}&open=x~a`, 'blog')).toBe(`project=blog&${rest}&open=x%7Ea`)
    expect(narrowLlm(`project=*&${rest}&by=project&open=shop`, 'shop')).toBe(`project=shop&${rest}`)
  })
  it('links to a project, a range and a group', () => {
    expect(llmHref({ project: 'shop', range: { last: '7d' }, by: 'service', open: 'web' })).toBe('/llm?project=shop&last=7d&by=service&open=web')
  })
})

describe('groups', () => {
  const r = { projects: [{ ...stats(), project: shop }, { ...stats(), project: blog }], models: [model('b'), model('a', { provider: 'other' }), model('a'), model(null, { provider: null })], paths: [{ ...stats(), project: shop, path: null }, { ...stats(), project: shop, path: 'GET /a' }, { ...stats(), project: blog, path: 'GET /a' }], services: [{ ...stats(), project: shop, service: 'web' }] }
  it('have ids of their own in each grouping', () => {
    for (const by of ['model', 'path', 'service', 'project'] as const) {
      const groups = groupsOf(r, by, '*')
      expect(new Set(groups.map((g) => g.key)).size).toBe(groups.length)
      // the URL holds the id and whose it is: that leads back to the group
      for (const g of groups) expect(openGroup(parseLlmView(withLlmView('project=*', { by, open: g.id, in: g.projects[0].project.slug })), '*')!.key).toBe(g.key)
    }
    for (const g of groupsOf({ ...r, paths: r.paths.slice(0, 2) }, 'path', 'shop')) expect(openGroup(parseLlmView(withLlmView('project=shop', { by: 'path', open: g.id })), 'shop')!.key).toBe(g.key)
    for (const g of groupsOf(r, 'model', 'shop')) expect(openGroup(parseLlmView(withLlmView('project=shop', { open: g.id })), 'shop')!.key).toBe(g.key)
  })
  it('know their one project, or that a model has several', () => {
    const shared = model('a', { projects: [shop, blog].map((project) => ({ ...stats(), project })) })
    expect(groupsOf({ ...r, models: [shared, model('b')] }, 'model', '*').map(projectOf)).toEqual([null, shop])
  })
  it('sort by name with the nameless last, either way', () => {
    const names = (reverse: boolean) => sortGroups(groupsOf(r, 'model', '*'), { sort: 'name', reverse }).map((g) => g.name)
    expect(names(false)).toEqual(['a', 'a', 'b', null])
    expect(names(true)).toEqual(['b', 'a', 'a', null])
  })
  it('match by name and provider', () => {
    expect(groupsOf(r, 'model', '*').filter((g) => matchesGroup(g, 'OTHER a'))).toHaveLength(1)
    expect(groupsOf(r, 'path', '*').filter((g) => matchesGroup(g, '/a'))).toHaveLength(2)
  })
  it('split into the finest rows, with the prices of their models', () => {
    const rows = [row(), row({ path: null }), row({ model: 'b' }), row({ provider: 'other' })]
    expect(partsOf(rows, 'model', modelId(rows[0]), null)).toEqual([rows[0], rows[1]])
    expect(partsOf(rows, 'path', '~', 'shop')).toEqual([rows[1]])
    expect(partsOf(rows, 'service', 'web', 'shop')).toHaveLength(4)
    expect(partsOf(rows, 'service', 'web', 'blog')).toHaveLength(0)
    expect(partsOf(rows, 'project', 'shop', 'shop')).toHaveLength(4)
    const price = { input: 1, output: 2 }
    const models = [model('a', { billed: [{ model: 'a-1', price }, { model: 'a-2', price: null }] }), model('c', { billed: [{ model: 'c', price }] })]
    expect(pricesOf(models, [rows[0], rows[1]])).toEqual([{ provider: 'example-ai', model: 'a-1', price }, { provider: 'example-ai', model: 'a-2', price: null }])
  })
})

describe('the chart', () => {
  const bucket = (m: string, o: Partial<LlmBucket> = {}): LlmBucket => ({ ...stats(), bucket: '1970-01-01T00:00:00.000Z', provider: 'example-ai', model: m, ...o })
  const meta = { ms: 1, bytesScanned: 1, from: 0, to: 60_000 }
  const many = Array.from({ length: 7 }, (_, i) => model(`m${i}`, { cost: i, calls: 10 - i }))

  it('names as many models as there are colours, each a different one, and counts the rest', () => {
    const s = modelSeries(many)
    expect(s.names.size).toBe(SERIES_COUNT)
    expect(new Set(s.colors.values()).size).toBe(SERIES_COUNT)
    expect(s.others).toBe(2)
  })
  it('names a model that leads in any measure, priced or not', () => {
    const s = modelSeries([...many.map((m) => ({ ...m, cost: 100 })), model('busy', { ...unpriced, calls: 500 }), model('slow', { ...unpriced, totalNs: 1e13 })])
    expect(s.names.has('example-ai~busy')).toBe(true)
    expect(s.names.has('example-ai~slow')).toBe(true)
  })
  it('tells one model at two providers apart', () => {
    const s = modelSeries([model('a'), model('a', { provider: 'other' })])
    expect(new Set(s.names.values()).size).toBe(2)
    expect(s.colors.size).toBe(2)
  })
  it('gives each measure, leaving out what has no cost rather than drawing 0', () => {
    const s = modelSeries([model('a'), model('b', unpriced)])
    const r = { series: { bucketSeconds: 60, buckets: [bucket('a'), bucket('b', unpriced), bucket('gone')] }, meta }
    const values = (chart: 'cost' | 'tokens' | 'time' | 'calls') => llmHistogram(r, chart, s).buckets.map((b) => [b.model ?? b.other, b.value])
    expect(values('cost')).toEqual([['a', 0.5], [true, 0.5]])
    expect(values('tokens')).toEqual([['a', 150], ['b', 150], [true, 150]])
    expect(values('time')[1]).toEqual(['b', 1e9])
    expect(values('calls')[1]).toEqual(['b', 1])
  })
})

describe('one group’s calls', () => {
  const by = (f: ReturnType<typeof callFilters>) => Object.fromEntries((f ?? []).map((x) => [x.field, x]))
  const models = [model('a'), model('b'), model('b', { provider: 'other' })]
  it('are found with filters the API and the Explorer accept, but not by path', () => {
    const lists = [
      callFilters('model', { name: 'a', provider: 'example-ai' }, models, [row()]),
      callFilters('model', { name: null, provider: null }, models, [row({ model: null })]),
      callFilters('service', { name: 'web', provider: null }, models, [row(), row({ operation: null })]),
      callFilters('project', { name: 'Shop', provider: null }, models, [row()]),
      callFilters('service', { name: null, provider: null }, models, [row({ service: null })]),
    ]
    for (const filters of lists) {
      expect(querySchema.safeParse({ signal: 'spans', timeRange: { last: '1h' }, filters }).success).toBe(true)
      for (const f of filters!) expect(decodeFilter(encodeFilter(f), 'spans')).toEqual(f)
    }
    expect(callFilters('path', { name: 'GET /a', provider: null }, models, [row()])).toBeNull()
  })
  it('name the provider only when two have the model', () => {
    expect(by(callFilters('model', { name: 'a', provider: 'example-ai' }, models, []))).not.toHaveProperty(['attr.gen_ai.provider.name'])
    expect(by(callFilters('model', { name: 'b', provider: 'other' }, models, []))).toHaveProperty(['attr.gen_ai.provider.name', 'value'], 'other')
  })
  it('go by the start of a name the API cut', () => {
    const name = 'x'.repeat(199) + '…'
    expect(callFilters('service', { name, provider: null }, [], [])![0]).toEqual({ field: 'service', op: 'starts_with', value: 'x'.repeat(199) })
  })

  const span = (id: string, attributes: Record<string, unknown>, o = {}) => ({ trace_id: 't', span_id: id, parent_span_id: null, status: 'OK', attributes, ...o })
  const chat = { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'a' }
  const ids = (rows: Parameters<typeof callsOf>[0]) => callsOf(rows).map((c) => c.row.span_id)
  it('leave out agents, tools and lookups without a model', () => {
    expect(ids([span('1', chat), span('2', { ...chat, 'gen_ai.operation.name': 'invoke_agent' }), span('3', { 'gen_ai.operation.name': 'retrieval' }), span('4', { 'gen_ai.request.model': 'a' }), span('5', { 'http.route': '/a' })])).toEqual(['1', '4'])
  })
  it('count a call recorded twice once, the inner span', () => {
    expect(ids([span('in', chat, { parent_span_id: 'out' }), span('out', chat), span('rerank', { ...chat, 'gen_ai.request.model': 'b' })])).toEqual(['in', 'rerank'])
  })
  it('count each token once, and say when there are none', () => {
    const [a, b, c] = callsOf([
      span('1', { ...chat, 'gen_ai.usage.input_tokens': 2, 'gen_ai.usage.cache_read.input_tokens': 900, 'gen_ai.usage.output_tokens': 5 }),
      span('2', { ...chat, 'gen_ai.usage.prompt_tokens': 1000, 'gen_ai.usage.cache_read.input_tokens': 900 }),
      span('3', chat, { status: 'ERROR' }),
    ])
    expect(a.tokens).toEqual({ input: 2, output: 5, cacheRead: 900, cacheWrite: 0 })
    expect(b.tokens).toEqual({ input: 100, output: 0, cacheRead: 900, cacheWrite: 0 })
    expect(c).toMatchObject({ tokens: null, failed: true })
  })
})

describe('the command', () => {
  it('lists by project over every project only', () => {
    expect(llmBy('path', false)).toBe('path')
    expect(llmBy('project', true)).toBe('project')
    expect(() => llmBy('project', false)).toThrow(/--all-projects/)
    expect(() => llmBy('agent', true)).toThrow(CliSyntaxError)
    expect(() => llmSort('name')).toThrow(CliSyntaxError)
  })
  it('sorts and cuts the chosen list, and keeps the rest of the answer', () => {
    const r = { models: [model('a'), model('b', { cost: 2 })], paths: [], services: [], projects: [{ ...stats(), project: shop }], totals: stats() } as unknown as LlmUsageResponse
    expect(usageAnswer(r, 'model', 'cost', 1)).toEqual({ answer: { ...r, models: [r.models[1]] }, of: 2 })
    expect(usageAnswer(r, 'project', 'cost', 5)).toEqual({ answer: r, of: 1 })
  })
})
