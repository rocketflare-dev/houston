// The query AST: what the UI, saved queries, monitors and (later) the model build. Never SQL; the Worker compiles it
// (worker/lib/query/compile.ts) and the tail matches it in memory (shared/query/match.ts).
import { z } from 'zod'
import { STREAMS, type FieldType } from '../otlp/schema.ts'
import { ALIASES } from '../otlp/semconv.ts'

export const SIGNALS = ['logs', 'spans', 'metrics'] as const
export type Signal = (typeof SIGNALS)[number]

/** Basin stream (and table) per query signal. */
export const STREAM = { logs: STREAMS.logs, spans: STREAMS.traces, metrics: STREAMS.metrics } as const

/** Value kinds the AST deals in; a column's Basin type maps onto one. */
export type Kind = 'string' | 'number' | 'bool' | 'timestamp'
const KIND: Record<FieldType, Kind | null> = { string: 'string', bool: 'bool', int32: 'number', int64: 'number', float32: 'number', float64: 'number', timestamp: 'timestamp', json: null }

/** Never a user field: the compiler always sets it from the session's project. */
const HIDDEN = new Set(['project_id'])

/** Filterable columns per signal (the stream schema minus json and hidden columns), with their kind. */
export const COLUMNS: Record<Signal, Record<string, Kind>> = Object.fromEntries(
  SIGNALS.map((s) => [s, Object.fromEntries(STREAM[s].schema.fields.filter((f) => KIND[f.type] && !HIDDEN.has(f.name)).map((f) => [f.name, KIND[f.type]!]))]),
) as Record<Signal, Record<string, Kind>>

/** json columns per signal (returned with rows, parsed by the client). */
export const JSON_COLUMNS: Record<Signal, string[]> = Object.fromEntries(
  SIGNALS.map((s) => [s, STREAM[s].schema.fields.filter((f) => f.type === 'json').map((f) => f.name)]),
) as Record<Signal, string[]>

/**
 * Basin's json functions (json_get_*, json_as_text, json_contains) fail the whole query on a document over this many
 * bytes (measured; not configurable). Both SQL writers guard every read with octet_length, so an oversized
 * `attributes` / `resource` reads as absent; the tail's matcher (match.ts) does the same.
 */
export const JSON_GET_MAX_BYTES = 2000

/** Attribute keys: OTel-style names (dots, dashes, slashes, colons, @). No quotes, spaces or control characters. */
export const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.\-/:@]{0,127}$/

/** `attr.<key>` reads `attributes`, `res.<key>` reads `resource`. */
export type FieldRef = { kind: 'column'; name: string; type: Kind } | { kind: 'json'; column: 'attributes' | 'resource'; key: string }

/** A promoted key (shared/otlp/semconv.ts) resolves to its column, when the signal has it: ingest moved it there. */
export function parseField(signal: Signal, field: string): FieldRef | null {
  const m = /^(attr|res)\.(.+)$/.exec(field)
  if (m) {
    if (!KEY_RE.test(m[2])) return null
    const column = m[1] === 'attr' ? 'attributes' : 'resource'
    const alias = Object.hasOwn(ALIASES[column], m[2]) ? ALIASES[column][m[2]] : undefined
    if (alias && Object.hasOwn(COLUMNS[signal], alias)) return { kind: 'column', name: alias, type: COLUMNS[signal][alias] }
    return { kind: 'json', column, key: m[2] }
  }
  const type = Object.hasOwn(COLUMNS[signal], field) ? COLUMNS[signal][field] : undefined
  return type ? { kind: 'column', name: field, type } : null
}

/** The field as stored: `attr.http.route` → `http_route`; anything else unchanged. */
export function canonicalField(signal: Signal, field: string): string {
  const ref = parseField(signal, field)
  return ref?.kind === 'column' ? ref.name : field
}

/** The free-text column per signal (`search`). */
export const SEARCH_COLUMN: Record<Signal, string> = { logs: 'body', spans: 'name', metrics: 'name' }

export const OPS = ['eq', 'neq', 'in', 'not_in', 'contains', 'starts_with', 'gt', 'gte', 'lt', 'lte', 'exists'] as const
export type Op = (typeof OPS)[number]
/** Which ops each kind takes. json fields take all; the value's type picks the extraction. */
export const OPS_FOR: Record<Kind, readonly Op[]> = {
  string: ['eq', 'neq', 'in', 'not_in', 'contains', 'starts_with', 'gt', 'gte', 'lt', 'lte', 'exists'],
  number: ['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'exists'],
  bool: ['eq', 'neq', 'exists'],
  timestamp: ['gt', 'gte', 'lt', 'lte', 'exists'],
}

const MAX_STR = 1024
/** Strings: no NUL or other C0 controls except tab (they have no business in a filter and some engines choke on them). */
const str = z.string().max(MAX_STR).regex(/^[^\u0000-\u0008\u000a-\u001f]*$/, 'control characters')
const num = z.number().finite()
const scalar = z.union([str, num, z.boolean()])
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/

export const filterSchema = z.object({
  field: z.string().max(140),
  op: z.enum(OPS),
  /** in/not_in: a list; exists: true (present) or false (absent), default true; else one value. */
  value: z.union([scalar, z.array(z.union([str, num])).min(1).max(100)]).optional(),
})
export type Filter = z.infer<typeof filterSchema>

/** Longest window a query may cover. */
export const MAX_WINDOW_MS = 30 * 86400_000
export const DURATION_RE = /^(\d{1,4})(s|m|h|d)$/
const UNIT = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
export const durationMs = (d: string) => {
  const m = DURATION_RE.exec(d)
  return m ? Number(m[1]) * UNIT[m[2] as keyof typeof UNIT] : NaN
}

/** Absolute (epoch ms) or relative to now (`15m`, `1h`, `7d`). */
export const timeRangeSchema = z.union([
  z.object({ from: z.number().int().nonnegative(), to: z.number().int().positive() }).strict(),
  z.object({ last: z.string().regex(DURATION_RE) }).strict(),
])
export type TimeRange = z.infer<typeof timeRangeSchema>

export const AGG_FNS = ['count', 'count_distinct', 'avg', 'min', 'max', 'sum', 'p50', 'p90', 'p95', 'p99', 'error_ratio'] as const
export type AggFn = (typeof AGG_FNS)[number]
/** Functions that need a numeric field (count_distinct takes any field; count and error_ratio take none). */
export const NUMERIC_AGGS: readonly AggFn[] = ['avg', 'min', 'max', 'sum', 'p50', 'p90', 'p95', 'p99']

export const MAX_LIMIT = 1000
export const DEFAULT_LIMIT = 100

/** The AST's fields before the cross-field checks (the model's build_query tool is derived from it). */
export const queryObject = z
  .object({
    signal: z.enum(SIGNALS),
    timeRange: timeRangeSchema,
    filters: z.array(filterSchema).max(30).default([]),
    /** Free text: a case-insensitive substring of the body (logs) or name (spans, metrics). */
    search: str.max(256).optional(),
    groupBy: z.array(z.string().max(140)).max(3).optional(),
    agg: z.object({ fn: z.enum(AGG_FNS), field: z.string().max(140).optional() }).strict().optional(),
    orderBy: z.object({ field: z.string().max(140), dir: z.enum(['asc', 'desc']).default('desc') }).strict().optional(),
    limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  })
  .strict()

export const querySchema = queryObject
  .superRefine((q, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message })
    q.filters.forEach((f, i) => {
      const ref = parseField(q.signal, f.field)
      if (!ref) return issue(['filters', i, 'field'], `unknown field ${f.field}`)
      const err = checkFilter(ref, f)
      if (err) issue(['filters', i, 'value'], err)
    })
    q.groupBy?.forEach((g, i) => {
      const ref = parseField(q.signal, g)
      if (!ref) issue(['groupBy', i], `unknown field ${g}`)
      else if (ref.kind === 'column' && ref.type === 'timestamp') issue(['groupBy', i], 'group by a timestamp: use the histogram')
    })
    if (q.agg) {
      const { fn, field } = q.agg
      if (fn === 'count' || fn === 'error_ratio') {
        if (field) issue(['agg', 'field'], `${fn} takes no field`)
        if (fn === 'error_ratio' && q.signal === 'metrics') issue(['agg', 'fn'], 'error_ratio is for logs and spans')
      } else {
        const ref = field ? parseField(q.signal, field) : null
        if (!ref) issue(['agg', 'field'], `${fn} needs a field`)
        else if (NUMERIC_AGGS.includes(fn) && ref.kind === 'column' && ref.type !== 'number') issue(['agg', 'field'], `${fn} needs a numeric field`)
      }
    }
    if (q.groupBy?.length && !q.agg) issue(['agg'], 'groupBy needs agg')
    if (q.orderBy && !q.agg && !parseField(q.signal, q.orderBy.field)) issue(['orderBy', 'field'], `unknown field ${q.orderBy.field}`)
    if (q.orderBy && q.agg && q.orderBy.field !== 'value' && !q.groupBy?.includes(q.orderBy.field)) issue(['orderBy', 'field'], 'order an aggregate by value or a groupBy field')
    if ('from' in q.timeRange) {
      if (q.timeRange.to <= q.timeRange.from) issue(['timeRange'], 'to must be after from')
      else if (q.timeRange.to - q.timeRange.from > MAX_WINDOW_MS) issue(['timeRange'], 'window longer than 30 days')
    } else if (!(durationMs(q.timeRange.last) <= MAX_WINDOW_MS && durationMs(q.timeRange.last) > 0)) issue(['timeRange', 'last'], 'between 1s and 30d')
  })
  // normalise: promoted attribute keys become their columns everywhere a field is named
  .transform((q) => {
    const c = (f: string) => canonicalField(q.signal, f)
    return {
      ...q,
      filters: q.filters.map((f) => ({ ...f, field: c(f.field) })),
      ...(q.groupBy && { groupBy: q.groupBy.map(c) }),
      ...(q.agg?.field && { agg: { ...q.agg, field: c(q.agg.field) } }),
      ...(q.orderBy && { orderBy: { ...q.orderBy, field: q.orderBy.field === 'value' && q.agg ? 'value' : c(q.orderBy.field) } }),
    }
  })
export type Query = z.infer<typeof querySchema>
export type QueryInput = z.input<typeof querySchema>

/** null when the filter's value fits its field and op, else why not. */
export function checkFilter(ref: FieldRef, f: Filter): string | null {
  const v = f.value
  if (f.op === 'exists') return v === undefined || typeof v === 'boolean' ? null : 'exists takes true or false'
  if (v === undefined) return `${f.op} needs a value`
  const list = f.op === 'in' || f.op === 'not_in'
  if (list !== Array.isArray(v)) return list ? `${f.op} takes a list` : `${f.op} takes one value`
  const values = Array.isArray(v) ? v : [v]
  if (ref.kind === 'json') {
    // the value's type picks the extraction: strings, numbers or booleans, never mixed
    const kinds = new Set(values.map((x) => typeof x))
    if (kinds.size > 1) return 'mixed value types'
    const k = [...kinds][0]
    if ((f.op === 'contains' || f.op === 'starts_with') && k !== 'string') return `${f.op} takes a string`
    if (k === 'boolean' && f.op !== 'eq' && f.op !== 'neq') return `${f.op} does not take a boolean`
    return null
  }
  if (!OPS_FOR[ref.type].includes(f.op)) return `${f.op} does not apply to ${ref.name}`
  const want = ref.type === 'number' ? 'number' : ref.type === 'bool' ? 'boolean' : 'string'
  if (values.some((x) => typeof x !== want)) return `${ref.name} takes a ${ref.type}`
  if (ref.type === 'timestamp' && values.some((x) => !RFC3339.test(x as string))) return 'timestamps are RFC3339 with Z'
  return null
}

/** Resolves a time range against `now`: epoch ms [from, to). */
export function resolveRange(r: TimeRange, now: number): { from: number; to: number } {
  return 'from' in r ? { from: r.from, to: r.to } : { from: now - durationMs(r.last), to: now }
}
