// OTLP/HTTP JSON by hand: the records this package keeps (`LogData`, `SpanData`, `MetricData`) and their encoding as
// `ExportLogsServiceRequest`, `ExportTraceServiceRequest` and `ExportMetricsServiceRequest`. Ids are lowercase hex,
// times epoch ms turned into nanosecond strings, attribute values the OTLP `AnyValue` variants. Pure, no I/O.
import type { MetricData } from './metrics.ts'

/** An attribute value: a primitive or a homogeneous array of primitives. */
export type AttributeValue = string | number | boolean | string[] | number[] | boolean[]
/** Attributes by key. `undefined` and `null` values (and non-finite numbers) are dropped when encoded. */
export type Attributes = Record<string, AttributeValue | null | undefined>

/** Log levels, lowest first. */
export type SeverityName = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

/** The OTLP severity number at the bottom of each range (TRACE 1 … FATAL 21). */
export const SEVERITY_NUMBER: Record<SeverityName, number> = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
}

/** OTLP span kinds by name. */
export type SpanKindName = 'internal' | 'server' | 'client' | 'producer' | 'consumer'

const SPAN_KIND: Record<SpanKindName, number> = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 }

/** OTLP span status codes by name. */
export type SpanStatusCode = 'unset' | 'ok' | 'error'

const STATUS_CODE: Record<SpanStatusCode, number> = { unset: 0, ok: 1, error: 2 }

/** One log record as kept before export. */
export interface LogData {
  /** Epoch ms. */
  time: number
  severity: SeverityName
  /** Absent for an event without a message. */
  body?: string
  attributes: Attributes
  traceId?: string
  spanId?: string
  eventName?: string
}

/** One span event (an `exception`, say). */
export interface SpanEventData {
  name: string
  /** Epoch ms. */
  time: number
  attributes: Attributes
}

/** One finished span as kept before export. */
export interface SpanData {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: SpanKindName
  /** Epoch ms. */
  startTime: number
  /** Epoch ms. */
  endTime: number
  status: SpanStatusCode
  statusMessage?: string
  attributes: Attributes
  events: SpanEventData[]
}

export type OtlpAnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: OtlpAnyValue[] } }

export interface OtlpKeyValue {
  key: string
  value: OtlpAnyValue
}

export interface OtlpScope {
  name: string
  version?: string
}

export interface OtlpLogRecord {
  timeUnixNano: string
  observedTimeUnixNano: string
  severityNumber: number
  severityText: string
  body?: { stringValue: string }
  attributes: OtlpKeyValue[]
  traceId?: string
  spanId?: string
  eventName?: string
}

/** The body of a POST to `/v1/logs`. */
export interface OtlpLogsRequest {
  resourceLogs: {
    resource: { attributes: OtlpKeyValue[] }
    scopeLogs: { scope: OtlpScope; logRecords: OtlpLogRecord[] }[]
  }[]
}

export interface OtlpSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: OtlpKeyValue[]
  events: { timeUnixNano: string; name: string; attributes: OtlpKeyValue[] }[]
  status: { code: number; message?: string }
}

/** The body of a POST to `/v1/traces`. */
export interface OtlpTracesRequest {
  resourceSpans: {
    resource: { attributes: OtlpKeyValue[] }
    scopeSpans: { scope: OtlpScope; spans: OtlpSpan[] }[]
  }[]
}

function anyValue(value: AttributeValue): OtlpAnyValue {
  if (Array.isArray(value)) return { arrayValue: { values: (value as (string | number | boolean)[]).map(anyValue) } }
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
}

const isPrimitive = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
const isAttributeValue = (v: unknown): v is AttributeValue => isPrimitive(v) || (Array.isArray(v) && v.every(isPrimitive))

function keyValues(attributes: Attributes): OtlpKeyValue[] {
  const out: OtlpKeyValue[] = []
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'number' && !Number.isFinite(value)) continue
    if (!isAttributeValue(value)) continue // untyped callers: never encode an object as a value
    out.push({ key, value: anyValue(value) })
  }
  return out
}

/** Epoch ms (fractions allowed) → nanoseconds as a decimal string. */
function unixNano(ms: number): string {
  const whole = Math.floor(ms)
  const micros = Math.round((ms - whole) * 1000)
  return (BigInt(whole) * 1_000_000n + BigInt(micros) * 1000n).toString()
}

function toOtlpLogRecord(log: LogData): OtlpLogRecord {
  const time = unixNano(log.time)
  return {
    timeUnixNano: time,
    observedTimeUnixNano: time,
    severityNumber: SEVERITY_NUMBER[log.severity],
    severityText: log.severity.toUpperCase(),
    ...(log.body !== undefined && { body: { stringValue: log.body } }),
    attributes: keyValues(log.attributes),
    ...(log.traceId && { traceId: log.traceId }),
    ...(log.spanId && { spanId: log.spanId }),
    ...(log.eventName && { eventName: log.eventName }),
  }
}

function toOtlpSpan(span: SpanData): OtlpSpan {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId && { parentSpanId: span.parentSpanId }),
    name: span.name,
    kind: SPAN_KIND[span.kind],
    startTimeUnixNano: unixNano(span.startTime),
    endTimeUnixNano: unixNano(Math.max(span.endTime, span.startTime)),
    attributes: keyValues(span.attributes),
    events: span.events.map((e) => ({ timeUnixNano: unixNano(e.time), name: e.name, attributes: keyValues(e.attributes) })),
    status: {
      code: STATUS_CODE[span.status],
      ...(span.status === 'error' && span.statusMessage && { message: span.statusMessage }),
    },
  }
}

/** Log records as one OTLP/JSON logs request under `resource` and `scope`. */
export function logsRequest(logs: LogData[], resource: Attributes, scope: OtlpScope): OtlpLogsRequest {
  return { resourceLogs: [{ resource: { attributes: keyValues(resource) }, scopeLogs: [{ scope, logRecords: logs.map(toOtlpLogRecord) }] }] }
}

/** Spans as one OTLP/JSON traces request under `resource` and `scope`. */
export function tracesRequest(spans: SpanData[], resource: Attributes, scope: OtlpScope): OtlpTracesRequest {
  return { resourceSpans: [{ resource: { attributes: keyValues(resource) }, scopeSpans: [{ scope, spans: spans.map(toOtlpSpan) }] }] }
}

export interface OtlpHistogramDataPoint {
  attributes: OtlpKeyValue[]
  startTimeUnixNano: string
  timeUnixNano: string
  count: string
  sum: number
  min: number
  max: number
  bucketCounts: string[]
  explicitBounds: number[]
}

export interface OtlpNumberDataPoint {
  attributes: OtlpKeyValue[]
  startTimeUnixNano: string
  timeUnixNano: string
  asDouble: number
}

export interface OtlpMetric {
  name: string
  unit: string
  description: string
  histogram?: { dataPoints: OtlpHistogramDataPoint[]; aggregationTemporality: number }
  sum?: { dataPoints: OtlpNumberDataPoint[]; aggregationTemporality: number; isMonotonic: boolean }
}

/** The body of a POST to `/v1/metrics`. */
export interface OtlpMetricsRequest {
  resourceMetrics: {
    resource: { attributes: OtlpKeyValue[] }
    scopeMetrics: { scope: OtlpScope; metrics: OtlpMetric[] }[]
  }[]
}

const DELTA = 1

function toOtlpMetric(m: MetricData): OtlpMetric {
  const times = { startTimeUnixNano: unixNano(m.startTime), timeUnixNano: unixNano(m.endTime) }
  const head = { name: m.name, unit: m.unit, description: m.description }
  if (m.kind === 'sum') {
    return {
      ...head,
      sum: { aggregationTemporality: DELTA, isMonotonic: m.monotonic, dataPoints: m.points.map((p) => ({ attributes: keyValues(p.attributes), ...times, asDouble: p.value })) },
    }
  }
  return {
    ...head,
    histogram: {
      aggregationTemporality: DELTA,
      dataPoints: m.points.map((p) => ({
        attributes: keyValues(p.attributes),
        ...times,
        count: String(p.count),
        sum: p.sum,
        min: p.min,
        max: p.max,
        bucketCounts: p.bucketCounts.map(String),
        explicitBounds: m.bounds,
      })),
    },
  }
}

/** Metrics (delta histograms and sums) as one OTLP/JSON metrics request under `resource` and `scope`. */
export function metricsRequest(metrics: MetricData[], resource: Attributes, scope: OtlpScope): OtlpMetricsRequest {
  return { resourceMetrics: [{ resource: { attributes: keyValues(resource) }, scopeMetrics: [{ scope, metrics: metrics.map(toOtlpMetric) }] }] }
}
