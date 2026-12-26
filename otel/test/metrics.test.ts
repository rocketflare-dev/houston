// Metrics: what each span records (instruments, semconv attributes, buckets), the delta period, the cardinality cap,
// the OTLP/JSON encoding, and the export path in createHouston (first flush at once, then rate-limited; off is free;
// no values leave).
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { genAiSpanSink, recordGenAi, traceGenAi } from '../src/genai.ts'
import { houstonMiddleware } from '../src/hono.ts'
import { createHouston, houstonOptionsFromEnv, withRequest } from '../src/index.ts'
import { createMetrics, DB_DURATION_BUCKETS, type HistogramPoint, HTTP_DURATION_BUCKETS, type MetricData, OVERFLOW } from '../src/metrics.ts'
import { metricsRequest, type OtlpMetricsRequest, type SpanData } from '../src/otlp.ts'
import { pricingLookup } from '../src/pricing.ts'
import { instrumentPgClient } from '../src/sql.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

const SECRET = 'sk_live_metrics_probe_4242'

function span(over: Partial<SpanData>): SpanData {
  return { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'x', kind: 'internal', startTime: 1_000, endTime: 1_100, status: 'unset', attributes: {}, events: [], ...over }
}

const server = (over: Partial<SpanData> = {}, attributes = {}) =>
  span({ kind: 'server', ...over, attributes: { 'http.request.method': 'GET', 'http.route': '/api/orders/:id', 'url.path': '/api/orders/7', 'http.response.status_code': 200, ...attributes } })

const byName = (out: MetricData[], name: string) => out.find((m) => m.name === name)

describe('recording from spans', () => {
  it('a SERVER span is one http.server.request.duration observation in seconds, by method, route template and status', () => {
    const m = createMetrics({ now: 0 })
    m.recordSpan(server({ startTime: 1_000, endTime: 1_040 }))
    const h = byName(m.collect(5_000), 'http.server.request.duration')
    expect(h).toMatchObject({ unit: 's', kind: 'histogram', bounds: HTTP_DURATION_BUCKETS })
    expect(h?.points).toHaveLength(1)
    expect(h?.points[0]).toMatchObject({ count: 1, sum: 0.04, min: 0.04, max: 0.04 })
    expect(h?.points[0].attributes).toEqual({ 'http.request.method': 'GET', 'http.route': '/api/orders/:id', 'http.response.status_code': 200 })
  })

  it('never uses the raw path: no route template, no http.route', () => {
    const m = createMetrics()
    m.recordSpan(server({}, { 'http.route': undefined }))
    const [h] = m.collect(Date.now())
    expect(h.points[0].attributes['http.route']).toBeUndefined()
    expect(JSON.stringify(h)).not.toContain('/api/orders/7')
  })

  it('a 5xx gets error.type: the exception type, else the status code', () => {
    const m = createMetrics()
    m.recordSpan(server({ status: 'error', events: [{ name: 'exception', time: 0, attributes: { 'exception.type': 'TypeError' } }] }, { 'http.response.status_code': 500 }))
    m.recordSpan(server({ status: 'error' }, { 'http.response.status_code': 503 }))
    const types = m.collect(Date.now())[0].points.map((p) => p.attributes['error.type'])
    expect(types.sort()).toEqual(['503', 'TypeError'])
  })

  it('an unknown method is _OTHER', () => {
    const m = createMetrics()
    m.recordSpan(server({}, { 'http.request.method': 'BREW' }))
    expect(m.collect(Date.now())[0].points[0].attributes['http.request.method']).toBe('_OTHER')
  })

  it('a SQL statement span is db.client.operation.duration by system, operation and table, never the text', () => {
    const m = createMetrics()
    m.recordSpan(span({ kind: 'client', startTime: 0, endTime: 3, attributes: { 'db.system.name': 'postgresql', 'db.operation.name': 'SELECT', 'db.collection.name': 'orders', 'db.query.text': `select '${SECRET}'` } }))
    const h = byName(m.collect(Date.now()), 'db.client.operation.duration')
    expect(h).toMatchObject({ unit: 's', bounds: DB_DURATION_BUCKETS })
    expect(h?.points[0].attributes).toEqual({ 'db.system.name': 'postgresql', 'db.operation.name': 'SELECT', 'db.collection.name': 'orders' })
    expect(JSON.stringify(h)).not.toContain(SECRET)
  })

  it('a transaction span (not a CLIENT statement) records nothing', () => {
    const m = createMetrics()
    m.recordSpan(span({ name: 'transaction', attributes: { 'db.system.name': 'postgresql' } }))
    expect(m.pending).toBe(false)
  })

  it('a gen_ai call records its duration, input and output tokens, and cost at the known price', () => {
    const m = createMetrics({ price: pricingLookup({ 'model-a': { input: 3, output: 15 } }) })
    m.recordSpan(
      span({
        kind: 'client',
        startTime: 0,
        endTime: 2_000,
        attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': 'model-a', 'gen_ai.response.model': 'model-a-20990101', 'gen_ai.usage.input_tokens': 1000, 'gen_ai.usage.output_tokens': 200 },
      }),
    )
    const out = m.collect(Date.now())
    const base = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': 'model-a', 'gen_ai.response.model': 'model-a-20990101' }
    expect(byName(out, 'gen_ai.client.operation.duration')?.points[0]).toMatchObject({ sum: 2, attributes: base })
    const tokens = byName(out, 'gen_ai.client.token.usage')
    expect(tokens?.unit).toBe('{token}')
    expect((tokens?.points as HistogramPoint[]).map((p) => [p.attributes['gen_ai.token.type'], p.sum])).toEqual([['input', 1000], ['output', 200]])
    const cost = byName(out, 'houston.gen_ai.cost')
    expect(cost).toMatchObject({ unit: 'USD', kind: 'sum', monotonic: true })
    expect(cost?.points[0].attributes).toEqual(base)
    expect((cost?.points[0] as { value: number }).value).toBeCloseTo((1000 * 3 + 200 * 15) / 1e6, 12)
  })

  it('prices cached tokens, whether or not the input tokens include them, and only at a cache price', () => {
    const cost = (usage: Record<string, number>, cache: { cacheRead?: number } = { cacheRead: 0.3 }) => {
      const m = createMetrics({ price: pricingLookup({ 'model-a': { input: 3, output: 15, ...cache } }) })
      m.recordSpan(span({ kind: 'client', attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-a', ...usage } }))
      return (byName(m.collect(5_000), 'houston.gen_ai.cost')?.points[0] as { value: number } | undefined)?.value
    }
    const usd = (100 * 3 + 20_000 * 0.3) / 1e6
    expect(cost({ 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.cache_read.input_tokens': 20_000 })).toBeCloseTo(usd, 12)
    expect(cost({ 'gen_ai.usage.input_tokens': 20_100, 'gen_ai.usage.cache_read.input_tokens': 20_000 })).toBeCloseTo(usd, 12)
    expect(cost({ 'gen_ai.usage.input_tokens': 20_100, 'gen_ai.usage.cache_read.input_tokens': 20_000 }, {})).toBeCloseTo(300 / 1e6, 12)
    expect(cost({ 'gen_ai.usage.input_tokens': 0, 'gen_ai.usage.cache_creation.input_tokens': 500 })).toBeUndefined()
  })

  it('an unknown model records tokens but no cost', () => {
    const m = createMetrics({ price: pricingLookup() })
    m.recordSpan(span({ kind: 'client', attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-unknown', 'gen_ai.usage.input_tokens': 10 } }))
    const out = m.collect(Date.now())
    expect(byName(out, 'gen_ai.client.token.usage')).toBeDefined()
    expect(byName(out, 'houston.gen_ai.cost')).toBeUndefined()
  })

  it('a failed gen_ai call carries error.type on its duration only', () => {
    const m = createMetrics()
    m.recordSpan(span({ kind: 'client', status: 'error', attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-a', 'error.type': 'rate_limited', 'gen_ai.usage.input_tokens': 5 } }))
    const out = m.collect(Date.now())
    expect(byName(out, 'gen_ai.client.operation.duration')?.points[0].attributes['error.type']).toBe('rate_limited')
    expect(byName(out, 'gen_ai.client.token.usage')?.points[0].attributes['error.type']).toBeUndefined()
  })

  it('other spans record nothing', () => {
    const m = createMetrics()
    m.recordSpan(span({ kind: 'internal', attributes: { 'http.request.method': 'GET' } }))
    m.recordSpan(span({ kind: 'consumer' }))
    expect(m.pending).toBe(false)
    expect(m.collect(Date.now())).toEqual([])
  })
})

describe('aggregation', () => {
  it('places a value on a bound in that bound’s bucket, and past the last in the overflow bucket', () => {
    const m = createMetrics()
    m.recordSpan(server({ startTime: 0, endTime: 5 })) // 0.005 s: the first bound
    m.recordSpan(server({ startTime: 0, endTime: 6 }))
    m.recordSpan(server({ startTime: 0, endTime: 60_000 }))
    const [p] = m.collect(Date.now())[0].points as HistogramPoint[]
    expect(p.bucketCounts).toHaveLength(HTTP_DURATION_BUCKETS.length + 1)
    expect(p.bucketCounts[0]).toBe(1)
    expect(p.bucketCounts[1]).toBe(1)
    expect(p.bucketCounts.at(-1)).toBe(1)
    expect(p).toMatchObject({ count: 3, min: 0.005, max: 60 })
  })

  it('sums the same attribute set into one point, whatever the key order', () => {
    const m = createMetrics()
    m.recordSpan(server())
    m.recordSpan(span({ kind: 'server', attributes: { 'http.response.status_code': 200, 'http.route': '/api/orders/:id', 'http.request.method': 'GET' } }))
    expect(m.collect(Date.now())[0].points).toHaveLength(1)
  })

  it('is delta: collect returns the period [start, now] and starts over', () => {
    const m = createMetrics({ now: 1_000 })
    m.recordSpan(server())
    const first = m.collect(11_000)
    expect(first[0]).toMatchObject({ startTime: 1_000, endTime: 11_000 })
    expect(m.pending).toBe(false)
    expect(m.collect(12_000)).toEqual([])
    m.recordSpan(server())
    expect(m.collect(21_000)[0]).toMatchObject({ startTime: 12_000, endTime: 21_000 })
  })

  it('caps attribute sets per instrument; the rest go to the overflow set', () => {
    const m = createMetrics({ maxSeries: 3 })
    for (let i = 0; i < 10; i++) m.recordSpan(server({}, { 'http.route': `/r${i}` }))
    const [h] = m.collect(Date.now())
    expect(h.points).toHaveLength(4)
    const overflow = (h.points as HistogramPoint[]).find((p) => p.attributes['otel.metric.overflow'] === true)
    expect(overflow?.attributes).toEqual(OVERFLOW)
    expect(overflow?.count).toBe(7)
  })
})

describe('encoding', () => {
  it('a delta histogram and a monotonic delta sum as OTLP/JSON', () => {
    const m = createMetrics({ now: 1_000, price: pricingLookup({ 'model-a': { input: 1, output: 1 } }) })
    m.recordSpan(server({ startTime: 0, endTime: 20 }))
    m.recordSpan(span({ kind: 'client', attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'model-a', 'gen_ai.usage.input_tokens': 10 } }))
    const body = metricsRequest(m.collect(2_000), { 'service.name': 'checkout' }, { name: 'scope', version: '1' })
    const { resource, scopeMetrics } = body.resourceMetrics[0]
    expect(attrs(resource.attributes)).toEqual({ 'service.name': 'checkout' })
    const metrics = scopeMetrics[0].metrics
    const http = metrics.find((x) => x.name === 'http.server.request.duration')
    expect(http?.histogram?.aggregationTemporality).toBe(1)
    expect(http?.histogram?.dataPoints[0]).toMatchObject({ startTimeUnixNano: '1000000000', timeUnixNano: '2000000000', count: '1', sum: 0.02, explicitBounds: HTTP_DURATION_BUCKETS })
    expect(http?.histogram?.dataPoints[0].bucketCounts.every((c) => /^\d+$/.test(c))).toBe(true)
    const cost = metrics.find((x) => x.name === 'houston.gen_ai.cost')
    expect(cost?.sum).toMatchObject({ aggregationTemporality: 1, isMonotonic: true })
    expect(cost?.sum?.dataPoints[0].asDouble).toBeCloseTo(10 / 1e6, 12)
  })
})

const metricPosts = (rec: ReturnType<typeof recordingFetch>) => rec.posts.filter((p) => p.url.endsWith('/v1/metrics'))
const metricNames = (rec: ReturnType<typeof recordingFetch>) =>
  metricPosts(rec).flatMap((p) => (p.body as OtlpMetricsRequest).resourceMetrics[0].scopeMetrics[0].metrics.map((m) => m.name))

function app(houston: ReturnType<typeof createHouston>) {
  const a = new Hono()
  a.use('*', houstonMiddleware(houston))
  a.get('/api/orders/:id', (c) => c.json({ ok: true }))
  return a
}

describe('export', () => {
  it('the first invocation in an isolate sends its metrics with its spans', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await app(houston).request('http://shop.example.test/api/orders/7')
    expect(metricPosts(rec)).toHaveLength(1)
    expect(metricPosts(rec)[0].headers.get('authorization')).toBe('Bearer hs_test_key')
    expect(metricNames(rec)).toEqual(['http.server.request.duration'])
  })

  it('later invocations within the interval add to the next export', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl, metricsIntervalMs: 60_000 })
    const a = app(houston)
    for (let i = 0; i < 3; i++) await a.request('http://shop.example.test/api/orders/7')
    expect(metricPosts(rec)).toHaveLength(1)
    await houston.flush()
    expect(metricPosts(rec)).toHaveLength(2)
    const point = (metricPosts(rec)[1].body as OtlpMetricsRequest).resourceMetrics[0].scopeMetrics[0].metrics[0].histogram?.dataPoints[0]
    expect(point?.count).toBe('2')
  })

  it('exports again at the end of the first invocation past the interval', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl, metricsIntervalMs: 0 })
    const a = app(houston)
    await a.request('http://shop.example.test/api/orders/7')
    await a.request('http://shop.example.test/api/orders/8')
    expect(metricPosts(rec)).toHaveLength(2)
  })

  it('spans through genAiSpanSink (exportSpans) record gen_ai metrics too', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const sink = genAiSpanSink(houston)
    await sink([
      {
        traceId: 'a'.repeat(32),
        spanId: 'c'.repeat(16),
        name: 'chat claude-haiku-4-5',
        kind: 'llm',
        startTime: 1_000,
        endTime: 1_500,
        status: 'ok',
        attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': 'claude-haiku-4-5', 'gen_ai.usage.input_tokens': 1_000, 'gen_ai.usage.output_tokens': 100 },
      },
    ])
    expect(metricNames(rec)).toEqual(expect.arrayContaining(['gen_ai.client.operation.duration', 'gen_ai.client.token.usage', 'houston.gen_ai.cost']))
  })

  it('withRequest records the route only when given one', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const handler = withRequest(houston, () => new Response('ok'), { route: () => '/items/:id' })
    await handler(new Request('http://shop.example.test/items/9'), {}, { waitUntil() {} })
    await new Promise((r) => setTimeout(r, 0))
    const body = metricPosts(rec)[0]?.body as OtlpMetricsRequest
    const point = body.resourceMetrics[0].scopeMetrics[0].metrics[0].histogram?.dataPoints[0]
    expect(attrs(point?.attributes)['http.route']).toBe('/items/:id')
  })

  it('metrics: false records and sends none, and logs and spans still go', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl, metrics: false })
    await app(houston).request('http://shop.example.test/api/orders/7')
    await houston.flush()
    expect(metricPosts(rec)).toEqual([])
    expect(rec.spans()).toHaveLength(1)
  })

  it('HOUSTON_METRICS=false turns metrics off; unset leaves them on', () => {
    const env = { HOUSTON_OTLP_ENDPOINT: 'https://houston.example.test', HOUSTON_API_KEY: 'k' }
    expect(houstonOptionsFromEnv({ ...env, HOUSTON_METRICS: 'false' })?.metrics).toBe(false)
    expect(houstonOptionsFromEnv(env)?.metrics).toBeUndefined()
  })

  it('a failed metrics export goes to onExportError and never reaches the caller', async () => {
    const rec = recordingFetch({ fail: true })
    const signals: string[] = []
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl, onExportError: (_e, s) => signals.push(s) })
    expect((await app(houston).request('http://shop.example.test/api/orders/7')).status).toBe(200)
    expect(signals.sort()).toEqual(['metrics', 'traces'])
  })

  it('no SQL text, parameter, prompt or path reaches the metrics', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl, genAiPricing: { 'model-a': { input: 1, output: 1 } } })
    const db = instrumentPgClient(houston, { query: async (_t: string, _p?: unknown[]) => ({ rows: [] }) })
    const a = new Hono()
    a.use('*', houstonMiddleware(houston))
    a.get('/api/orders/:id', async (c) => {
      await db.query(`select * from "orders" where note = '${SECRET}' and id = $1`, [SECRET])
      await traceGenAi(houston, { provider: 'anthropic', model: 'model-a', attributes: { 'gen_ai.input.messages': SECRET } }, async () => SECRET, () => ({ inputTokens: 3, outputTokens: 1, attributes: { 'gen_ai.output.messages': SECRET } }))
      recordGenAi(houston, { provider: 'anthropic', model: 'model-a', startTime: Date.now(), attributes: { prompt: SECRET } })
      return c.json({ ok: true })
    })
    await a.request(`http://shop.example.test/api/orders/${SECRET}`)
    expect(metricNames(rec).sort()).toEqual(['db.client.operation.duration', 'gen_ai.client.operation.duration', 'gen_ai.client.token.usage', 'houston.gen_ai.cost', 'http.server.request.duration'])
    expect(JSON.stringify(metricPosts(rec).map((p) => p.body))).not.toContain(SECRET)
  })
})
