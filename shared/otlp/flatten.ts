// OTLP requests to stream rows: one per log record, span or metric data point. Hot fields are columns (basin/*.schema.json);
// everything else stays in `resource` and `attributes` as flat objects keyed by the attribute name.
import type { AnyValue, KeyValue } from './gen/opentelemetry/proto/common/v1/common_pb.ts'
import type { Resource } from './gen/opentelemetry/proto/resource/v1/resource_pb.ts'
import type { InstrumentationScope } from './gen/opentelemetry/proto/common/v1/common_pb.ts'
import type { Requests } from './decode.ts'
import type { Row } from './validate.ts'
import { ATTRIBUTE_PROMOTED as AP, ENV_FALLBACK, LOG_PROMOTED as LP, RESOURCE_PROMOTED as RP } from './semconv.ts'

/** Log bodies longer than this (UTF-16 units) are cut; the full length goes in attributes['houston.body_length']. */
export const BODY_MAX = 32_768
/** service.name when the resource has none (the semconv default). */
export const UNKNOWN_SERVICE = 'unknown_service'

/** Containers (arrays, kvlists) nested deeper than this in one value are cut to null. */
export const MAX_DEPTH = 8
/** Attributes kept per list (a record's, a resource's, an event's, a kvlist value); the rest are dropped. */
export const MAX_ATTRIBUTES = 256

/** What the caps took out of one request: attributes dropped, nested values cut. Reported back as a warning. */
export type Caps = { dropped: number; cut: number }

/** The response's warnings for what the caps took, if anything. */
export function capWarnings(c: Caps): string[] {
  const out: string[] = []
  if (c.dropped) out.push(`${c.dropped} attributes dropped (over ${MAX_ATTRIBUTES} per item)`)
  if (c.cut) out.push(`${c.cut} values cut (nested over ${MAX_DEPTH} deep)`)
  return out
}

type Attrs = Record<string, unknown>

// --- values ---

const toHex = (b: Uint8Array) => {
  let s = ''
  for (const x of b) s += x.toString(16).padStart(2, '0')
  return s
}
/** Hex id, or undefined when empty, the wrong length or all zeros (the "invalid" id). */
const id = (b: Uint8Array, len: number) => (b.length === len && b.some((x) => x !== 0) ? toHex(b) : undefined)

const b64 = (b: Uint8Array) => {
  let s = ''
  for (const x of b) s += String.fromCharCode(x)
  return btoa(s)
}

/** A finite JS number when exact, else a decimal string (big ints) or the IEEE name (NaN, Infinity). */
const num = (v: number) => (Number.isFinite(v) ? v : String(v))
const int = (v: bigint) => (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString())

// counts for the request being flattened (flatten is synchronous, so one at a time)
let caps: Caps = { dropped: 0, cut: 0 }

/** A value as JSON; `depth` is how many containers hold it (a top-level attribute value is 1). */
export function anyValue(v: AnyValue | undefined, depth = 1): unknown {
  const x = v?.value
  if ((x?.case === 'arrayValue' || x?.case === 'kvlistValue') && depth > MAX_DEPTH) {
    caps.cut++
    return null
  }
  switch (x?.case) {
    case 'stringValue':
    case 'boolValue':
      return x.value
    case 'intValue':
      return int(x.value)
    case 'doubleValue':
      return num(x.value)
    case 'bytesValue':
      return b64(x.value)
    case 'arrayValue':
      return x.value.values.map((e) => anyValue(e, depth + 1))
    case 'kvlistValue':
      return attrs(x.value.values, depth + 1)
    default:
      return null
  }
}

/** KeyValue list to a flat object; a repeated key keeps the last value. Past MAX_ATTRIBUTES entries, dropped. */
export function attrs(kvs: KeyValue[], depth = 1): Attrs {
  const o: Attrs = {}
  const n = Math.min(kvs.length, MAX_ATTRIBUTES)
  for (let i = 0; i < n; i++) o[kvs[i].key] = anyValue(kvs[i].value, depth)
  caps.dropped += kvs.length - n
  return o
}

/** RFC3339 UTC from Unix nanoseconds, to the millisecond: Basin keeps timestamps to the ms (finer is truncated). */
export function rfc3339(ns: bigint): string {
  const d = new Date(Number(ns / 1_000_000n))
  return Number.isFinite(d.getTime()) ? d.toISOString() : 'invalid'
}

// --- semantic conventions: hot columns, old and new names, first match wins ---

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
const status = (v: unknown) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{3}$/.test(v) ? Number(v) : NaN
  return Number.isInteger(n) && n >= 100 && n <= 999 ? n : undefined
}

/** Takes the first of `keys` that parses, and removes it (and its other spellings) from `o`, so it's stored once. */
function take<T>(o: Attrs, keys: string[], parse: (v: unknown) => T | undefined): T | undefined {
  for (const k of keys) {
    const v = parse(o[k])
    if (v !== undefined) {
      for (const j of keys) if (parse(o[j]) !== undefined) delete o[j]
      return v
    }
  }
  return undefined
}

// the key lists live in semconv.ts (the query AST aliases the same keys to these columns)
const ENV = [...ENV_FALLBACK]

type ResourceCols = { service: string; env?: string; host?: string; service_version?: string; resource?: Attrs }

function resourceCols(r: Resource | undefined): ResourceCols {
  const o = attrs(r?.attributes ?? [])
  const service = take(o, [...RP.service], str) ?? UNKNOWN_SERVICE
  const env = take(o, [...RP.env], str)
  const host = take(o, [...RP.host], str)
  const service_version = take(o, [...RP.service_version], str)
  return { service, env, host, service_version, resource: nonEmpty(o) }
}

/** HTTP columns from record attributes; env too, when the resource doesn't have it. */
function httpCols(o: Attrs, env: string | undefined) {
  return {
    http_method: take(o, [...AP.http_method], str),
    http_route: take(o, [...AP.http_route], str),
    http_status: take(o, [...AP.http_status], status),
    env: env ?? take(o, ENV, str),
  }
}

const nonEmpty = (o: Attrs) => (Object.keys(o).length ? o : undefined)
const scopeName = (s: InstrumentationScope | undefined) => str(s?.name)

/** Drops undefined keys so rows only carry what they have. */
function compact(r: Row): Row {
  for (const k in r) if (r[k] === undefined) delete r[k]
  return r
}

// --- logs ---

const SEVERITIES = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const
/** severity_text to a SeverityNumber when the number is unset (the first of each range). */
const TEXT_LEVELS: Record<string, number> = {
  trace: 1, debug: 5, info: 9, information: 9, informational: 9, notice: 10, warn: 13, warning: 13,
  error: 17, err: 17, critical: 21, crit: 21, alert: 21, emergency: 21, emerg: 21, fatal: 21, panic: 21,
}

export function severityOf(n: number, text: string): { severity: string; severity_number: number } {
  const sn = n >= 1 && n <= 24 ? n : (TEXT_LEVELS[text.trim().toLowerCase()] ?? 0)
  return { severity: sn ? SEVERITIES[Math.floor((sn - 1) / 4)] : 'UNSPECIFIED', severity_number: sn }
}

/** The record's event name, else the first attribute that names one. Only a key whose value is the name leaves `a`. */
function eventNameOf(field: string, a: Attrs): string | undefined {
  const name = str(field) ?? LP.event_name.map((k) => str(a[k])).find((v) => v !== undefined)
  if (name !== undefined) for (const k of LP.event_name) if (a[k] === name) delete a[k]
  return name
}

export function flattenLogs(req: Requests['logs'], projectId: string, now = Date.now()): Row[] {
  const rows: Row[] = []
  const nowNs = BigInt(now) * 1_000_000n
  for (const rl of req.resourceLogs) {
    const res = resourceCols(rl.resource)
    for (const sl of rl.scopeLogs) {
      const scope = scopeName(sl.scope)
      for (const l of sl.logRecords) {
        const a = attrs(l.attributes)
        let body: string | undefined
        if (l.body?.value.case === 'stringValue') body = l.body.value.value
        else if (l.body?.value.case !== undefined) body = JSON.stringify(anyValue(l.body))
        if (body !== undefined && body.length > BODY_MAX) {
          a['houston.body_length'] = body.length
          body = body.slice(0, BODY_MAX)
        }
        const eventName = eventNameOf(l.eventName, a)
        const http = httpCols(a, res.env)
        rows.push(
          compact({
            project_id: projectId,
            ts: rfc3339(l.timeUnixNano || l.observedTimeUnixNano || nowNs),
            service: res.service,
            ...severityOf(l.severityNumber, l.severityText),
            severity_text: str(l.severityText),
            body: body || undefined,
            event_name: eventName,
            trace_id: id(l.traceId, 16),
            span_id: id(l.spanId, 8),
            ...http,
            host: res.host,
            service_version: res.service_version,
            scope,
            resource: res.resource,
            attributes: nonEmpty(a),
          }),
        )
      }
    }
  }
  return rows
}

// --- spans ---

const KINDS = ['UNSPECIFIED', 'INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER']
const STATUSES = ['UNSET', 'OK', 'ERROR']

export function flattenSpans(req: Requests['traces'], projectId: string): Row[] {
  const rows: Row[] = []
  for (const rs of req.resourceSpans) {
    const res = resourceCols(rs.resource)
    for (const ss of rs.scopeSpans) {
      const scope = scopeName(ss.scope)
      for (const s of ss.spans) {
        const a = attrs(s.attributes)
        const http = httpCols(a, res.env)
        const dur = s.endTimeUnixNano > s.startTimeUnixNano ? s.endTimeUnixNano - s.startTimeUnixNano : 0n
        const events = s.events.map((e) => compact({ ts: rfc3339(e.timeUnixNano), name: e.name, attributes: nonEmpty(attrs(e.attributes)) }))
        const links = s.links.map((l) => compact({ trace_id: toHex(l.traceId), span_id: toHex(l.spanId), attributes: nonEmpty(attrs(l.attributes)) }))
        rows.push(
          compact({
            project_id: projectId,
            ts: s.startTimeUnixNano ? rfc3339(s.startTimeUnixNano) : undefined, // no start time: refused
            service: res.service,
            trace_id: id(s.traceId, 16),
            span_id: id(s.spanId, 8),
            parent_span_id: id(s.parentSpanId, 8),
            name: s.name,
            kind: KINDS[s.kind] ?? 'UNSPECIFIED',
            duration_ns: dur <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(dur) : undefined,
            status: STATUSES[s.status?.code ?? 0] ?? 'UNSET',
            status_message: str(s.status?.message),
            ...http,
            host: res.host,
            service_version: res.service_version,
            scope,
            resource: res.resource,
            attributes: nonEmpty(a),
            events: events.length ? events : undefined,
            links: links.length ? links : undefined,
          }),
        )
      }
    }
  }
  return rows
}

// --- metrics ---

const TEMPORALITY = [undefined, 'DELTA', 'CUMULATIVE']
const fin = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? v : undefined)
const safe = (v: bigint) => (v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : undefined)
const counts = (v: bigint[]) => v.map((x) => int(x))

/**
 * One row per data point. `value` holds gauge and sum points; `count`/`sum`/`min`/`max` the distribution types, with
 * the shape in `buckets`: histogram `{ bounds, counts }`, exponential `{ scale, zero_count, zero_threshold, positive,
 * negative }` (each `{ offset, counts }`), summary `{ quantiles: [{ q, v }] }`. Exemplars are not kept.
 */
export function flattenMetrics(req: Requests['metrics'], projectId: string, now = Date.now()): Row[] {
  const rows: Row[] = []
  const nowNs = BigInt(now) * 1_000_000n
  for (const rm of req.resourceMetrics) {
    const res = resourceCols(rm.resource)
    for (const sm of rm.scopeMetrics) {
      const scope = scopeName(sm.scope)
      for (const m of sm.metrics) {
        const base = { project_id: projectId, service: res.service, name: m.name, unit: str(m.unit), description: str(m.description) }
        const point = (p: { attributes: KeyValue[]; timeUnixNano: bigint; startTimeUnixNano: bigint }, cols: Row) => {
          const a = attrs(p.attributes)
          rows.push(
            compact({
              ...base,
              ts: rfc3339(p.timeUnixNano || nowNs),
              start_ts: p.startTimeUnixNano ? rfc3339(p.startTimeUnixNano) : undefined,
              ...cols,
              env: res.env ?? take(a, ENV, str),
              host: res.host,
              service_version: res.service_version,
              scope,
              resource: res.resource,
              attributes: nonEmpty(a),
            }),
          )
        }
        const d = m.data
        switch (d.case) {
          case 'gauge':
          case 'sum':
            for (const p of d.value.dataPoints) {
              const v = p.value.case === 'asDouble' ? p.value.value : p.value.case === 'asInt' ? Number(p.value.value) : undefined
              const sum = d.case === 'sum' ? { temporality: TEMPORALITY[d.value.aggregationTemporality], monotonic: d.value.isMonotonic } : {}
              // a non-finite value is kept as such, and refused by validation
              point(p, { type: d.case, value: v, ...sum })
            }
            break
          case 'histogram':
            for (const p of d.value.dataPoints)
              point(p, {
                type: 'histogram',
                temporality: TEMPORALITY[d.value.aggregationTemporality],
                count: safe(p.count),
                sum: fin(p.sum),
                min: fin(p.min),
                max: fin(p.max),
                buckets: { bounds: p.explicitBounds.map(num), counts: counts(p.bucketCounts) },
              })
            break
          case 'exponentialHistogram':
            for (const p of d.value.dataPoints) {
              const side = (b: { offset: number; bucketCounts: bigint[] } | undefined) => ({ offset: b?.offset ?? 0, counts: counts(b?.bucketCounts ?? []) })
              point(p, {
                type: 'exp_histogram',
                temporality: TEMPORALITY[d.value.aggregationTemporality],
                count: safe(p.count),
                sum: fin(p.sum),
                min: fin(p.min),
                max: fin(p.max),
                buckets: { scale: p.scale, zero_count: int(p.zeroCount), zero_threshold: num(p.zeroThreshold), positive: side(p.positive), negative: side(p.negative) },
              })
            }
            break
          case 'summary':
            for (const p of d.value.dataPoints)
              point(p, {
                type: 'summary',
                count: safe(p.count),
                sum: fin(p.sum),
                buckets: { quantiles: p.quantileValues.map((q) => ({ q: num(q.quantile), v: num(q.value) })) },
              })
            break
        }
      }
    }
  }
  return rows
}

/** Rows for a decoded request of any signal; `counts` gets what the caps took out. */
export function flatten<S extends keyof Requests>(signal: S, req: Requests[S], projectId: string, now = Date.now(), counts: Caps = { dropped: 0, cut: 0 }): Row[] {
  caps = counts
  try {
    if (signal === 'logs') return flattenLogs(req as Requests['logs'], projectId, now)
    if (signal === 'traces') return flattenSpans(req as Requests['traces'], projectId)
    return flattenMetrics(req as Requests['metrics'], projectId, now)
  } finally {
    caps = { dropped: 0, cut: 0 }
  }
}
