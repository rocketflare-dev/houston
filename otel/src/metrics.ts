// Metrics from the spans the client already makes, aggregated per isolate with delta temporality: request, outbound
// HTTP, SQL and gen_ai durations, gen_ai tokens and (when the model's price is known) cost. Attributes are the semconv ones read off
// the span, never its text: no query, prompt or path. Pure: `collect` hands back what to send and starts a new period.
import type { Attributes, SpanData } from './otlp.ts'
import { costOf, splitTokens, type GenAiPrice } from './pricing.ts'

/** The semconv advisory buckets, in seconds (HTTP and gen_ai) and tokens. */
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]
export const DB_DURATION_BUCKETS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10]
export const GEN_AI_DURATION_BUCKETS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92]
export const GEN_AI_TOKEN_BUCKETS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]

/** Attribute sets kept per instrument per period; the rest fold into one `otel.metric.overflow` set. */
export const DEFAULT_MAX_SERIES = 200
export const OVERFLOW: Attributes = { 'otel.metric.overflow': true }

interface Instrument {
  name: string
  unit: string
  description: string
  bounds?: number[]
}

export const INSTRUMENTS = {
  http: { name: 'http.server.request.duration', unit: 's', description: 'Duration of HTTP server requests.', bounds: HTTP_DURATION_BUCKETS },
  httpClient: { name: 'http.client.request.duration', unit: 's', description: 'Duration of HTTP client requests.', bounds: HTTP_DURATION_BUCKETS },
  db: { name: 'db.client.operation.duration', unit: 's', description: 'Duration of database client operations.', bounds: DB_DURATION_BUCKETS },
  genAiDuration: { name: 'gen_ai.client.operation.duration', unit: 's', description: 'GenAI operation duration.', bounds: GEN_AI_DURATION_BUCKETS },
  genAiTokens: { name: 'gen_ai.client.token.usage', unit: '{token}', description: 'Number of input and output tokens used.', bounds: GEN_AI_TOKEN_BUCKETS },
  genAiCost: { name: 'houston.gen_ai.cost', unit: 'USD', description: 'GenAI cost at list prices.' },
} satisfies Record<string, Instrument>

/** One histogram data point over a period. */
export interface HistogramPoint {
  attributes: Attributes
  count: number
  sum: number
  min: number
  max: number
  /** One more than the bounds: the last is the overflow bucket. */
  bucketCounts: number[]
}

/** One sum data point over a period. */
export interface SumPoint {
  attributes: Attributes
  value: number
}

/** A metric with its points over one period (delta), as `metricsRequest` encodes it. */
export type MetricData = {
  name: string
  unit: string
  description: string
  /** Epoch ms: the period's start and end. */
  startTime: number
  endTime: number
} & ({ kind: 'histogram'; bounds: number[]; points: HistogramPoint[] } | { kind: 'sum'; monotonic: boolean; points: SumPoint[] })

export interface MetricsOptions {
  /** USD per 1M tokens by model; undefined for an unknown one (no cost recorded). */
  price?: (model: string | undefined) => GenAiPrice | undefined
  maxSeries?: number
  /** Epoch ms of the first period's start. */
  now?: number
}

export interface Metrics {
  /** Record what a finished span says. Spans that aren't a request, outbound call, statement or gen_ai call are ignored. */
  recordSpan(span: SpanData): void
  /** True when there is something to send. */
  readonly pending: boolean
  /** The period's metrics, ending at `now`; the aggregation starts over. */
  collect(now: number): MetricData[]
}

const METHODS = new Set(['CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'TRACE', 'QUERY'])
const MAX_VALUE = 256

const text = (v: unknown) => (typeof v === 'string' && v !== '' ? (v.length > MAX_VALUE ? v.slice(0, MAX_VALUE) : v) : undefined)
const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : undefined)
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

function compact(attributes: Attributes): Attributes {
  const out: Attributes = {}
  for (const [k, v] of Object.entries(attributes)) if (v !== undefined && v !== null) out[k] = v
  return out
}

/** The exception type on the span's first `exception` event. */
const exceptionType = (span: SpanData) => text(span.events.find((e) => e.name === 'exception')?.attributes['exception.type'])

/** `http.server.request.duration` attributes: the method (else `_OTHER`), the route template, the status, `error.type` on a 5xx or throw. */
export function httpAttributes(span: SpanData): Attributes {
  const a = span.attributes
  const method = typeof a['http.request.method'] === 'string' ? a['http.request.method'].toUpperCase() : undefined
  const status = int(a['http.response.status_code'])
  const failed = span.status === 'error' || (status !== undefined && status >= 500)
  return compact({
    'http.request.method': method && METHODS.has(method) ? method : '_OTHER',
    'http.route': text(a['http.route']),
    'http.response.status_code': status,
    'error.type': failed ? (text(a['error.type']) ?? exceptionType(span) ?? (status !== undefined ? String(status) : '_OTHER')) : undefined,
  })
}

/** `http.client.request.duration` attributes: method, host, port, status, `error.type`. Never the path or query. */
export function httpClientAttributes(span: SpanData): Attributes {
  const a = span.attributes
  const method = typeof a['http.request.method'] === 'string' ? a['http.request.method'].toUpperCase() : undefined
  const status = int(a['http.response.status_code'])
  const failed = span.status === 'error' || (status !== undefined && status >= 500)
  return compact({
    'http.request.method': method && METHODS.has(method) ? method : '_OTHER',
    'server.address': text(a['server.address']),
    'server.port': int(a['server.port']),
    'http.response.status_code': status,
    'error.type': failed ? (text(a['error.type']) ?? exceptionType(span) ?? (status !== undefined ? String(status) : '_OTHER')) : undefined,
  })
}

/** `db.client.operation.duration` attributes: system, operation, table, `error.type`. Never the query text. */
export function dbAttributes(span: SpanData): Attributes {
  const a = span.attributes
  return compact({
    'db.system.name': text(a['db.system.name']),
    'db.operation.name': text(a['db.operation.name']),
    'db.collection.name': text(a['db.collection.name']),
    'error.type': span.status === 'error' ? (text(a['error.type']) ?? '_OTHER') : undefined,
  })
}

/** gen_ai attributes: operation, provider, request and response model, and `error.type` (duration only). */
export function genAiMetricAttributes(span: SpanData, withError: boolean): Attributes {
  const a = span.attributes
  return compact({
    'gen_ai.operation.name': text(a['gen_ai.operation.name']),
    'gen_ai.provider.name': text(a['gen_ai.provider.name']),
    'gen_ai.request.model': text(a['gen_ai.request.model']),
    'gen_ai.response.model': text(a['gen_ai.response.model']),
    'error.type': withError && span.status === 'error' ? (text(a['error.type']) ?? '_OTHER') : undefined,
  })
}

const keyOf = (attributes: Attributes) =>
  JSON.stringify(
    Object.keys(attributes)
      .sort()
      .map((k) => [k, attributes[k]]),
  )

function bucketIndex(bounds: number[], value: number): number {
  for (let i = 0; i < bounds.length; i++) if (value <= bounds[i]) return i
  return bounds.length
}

/** The aggregator. Make one per isolate (`createHouston` does, unless `metrics: false`). */
export function createMetrics(options: MetricsOptions = {}): Metrics {
  const maxSeries = Math.max(1, options.maxSeries ?? DEFAULT_MAX_SERIES)
  let start = options.now ?? Date.now()
  let histograms = new Map<Instrument, Map<string, HistogramPoint>>()
  let sums = new Map<Instrument, Map<string, SumPoint>>()

  // the series for `attributes`, or the overflow one once the instrument holds maxSeries
  function series<P>(table: Map<Instrument, Map<string, P>>, instrument: Instrument, attributes: Attributes, make: (a: Attributes) => P): P {
    let points = table.get(instrument)
    if (!points) table.set(instrument, (points = new Map()))
    let key = keyOf(attributes)
    let point = points.get(key)
    if (!point) {
      if (points.size >= maxSeries) {
        key = keyOf(OVERFLOW)
        point = points.get(key)
        attributes = OVERFLOW
      }
      if (!point) points.set(key, (point = make(attributes)))
    }
    return point
  }

  function observe(instrument: Instrument, attributes: Attributes, value: number) {
    if (!Number.isFinite(value) || value < 0) return
    const bounds = instrument.bounds!
    const p = series(histograms, instrument, attributes, (a) => ({ attributes: a, count: 0, sum: 0, min: Infinity, max: -Infinity, bucketCounts: new Array(bounds.length + 1).fill(0) }))
    p.count++
    p.sum += value
    p.min = Math.min(p.min, value)
    p.max = Math.max(p.max, value)
    p.bucketCounts[bucketIndex(bounds, value)]++
  }

  function add(instrument: Instrument, attributes: Attributes, value: number) {
    if (!Number.isFinite(value) || value <= 0) return
    series(sums, instrument, attributes, (a) => ({ attributes: a, value: 0 })).value += value
  }

  function genAi(span: SpanData, seconds: number) {
    const base = genAiMetricAttributes(span, false)
    observe(INSTRUMENTS.genAiDuration, genAiMetricAttributes(span, true), seconds)
    const input = count(span.attributes['gen_ai.usage.input_tokens'])
    const output = count(span.attributes['gen_ai.usage.output_tokens'])
    if (input !== undefined) observe(INSTRUMENTS.genAiTokens, { ...base, 'gen_ai.token.type': 'input' }, input)
    if (output !== undefined) observe(INSTRUMENTS.genAiTokens, { ...base, 'gen_ai.token.type': 'output' }, output)
    const cacheRead = count(span.attributes['gen_ai.usage.cache_read.input_tokens'])
    const cacheWrite = count(span.attributes['gen_ai.usage.cache_creation.input_tokens'])
    if ([input, output, cacheRead, cacheWrite].every((n) => n === undefined)) return
    const price = options.price?.(text(span.attributes['gen_ai.response.model'])) ?? options.price?.(text(span.attributes['gen_ai.request.model']))
    const usd = price && costOf(price, splitTokens(input, output, cacheRead, cacheWrite)).usd
    if (usd) add(INSTRUMENTS.genAiCost, base, usd)
  }

  return {
    recordSpan(span) {
      const seconds = Math.max(0, span.endTime - span.startTime) / 1000
      const a = span.attributes
      if (span.kind === 'server' && typeof a['http.request.method'] === 'string') observe(INSTRUMENTS.http, httpAttributes(span), seconds)
      else if (span.kind === 'client' && typeof a['gen_ai.operation.name'] === 'string') genAi(span, seconds)
      else if (span.kind === 'client' && typeof a['db.system.name'] === 'string') observe(INSTRUMENTS.db, dbAttributes(span), seconds)
      else if (span.kind === 'client' && typeof a['http.request.method'] === 'string') observe(INSTRUMENTS.httpClient, httpClientAttributes(span), seconds)
    },
    get pending() {
      return histograms.size > 0 || sums.size > 0
    },
    collect(now) {
      const out: MetricData[] = []
      const period = { startTime: start, endTime: Math.max(now, start) }
      for (const [i, points] of histograms) out.push({ name: i.name, unit: i.unit, description: i.description, ...period, kind: 'histogram', bounds: i.bounds!, points: [...points.values()] })
      for (const [i, points] of sums) out.push({ name: i.name, unit: i.unit, description: i.description, ...period, kind: 'sum', monotonic: true, points: [...points.values()] })
      histograms = new Map()
      sums = new Map()
      start = period.endTime
      return out
    },
  }
}
