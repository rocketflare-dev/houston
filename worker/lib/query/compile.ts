// Basin SQL for the query AST (the other writer is drizzle-cube, held to the same bounds by worker/lib/cube/scope.ts).
// Input is a validated AST (shared/query/ast.ts) and the session's project; every query gets the project, the ts window,
// the __ingest_ts window and a capped LIMIT. Identifiers are double-quoted, literals typed and escaped, timestamps
// RFC3339 with Z.
import { COLUMNS, JSON_COLUMNS, JSON_GET_MAX_BYTES, MAX_LIMIT, parseField, resolveRange, SEARCH_COLUMN, STREAM, type AggFn, type FieldRef, type Filter, type Query, type Signal } from '../../../shared/query/ast.ts' // .ts: scripts/explain.ts loads this under node
import { ERROR_WHEN, INGEST_MARGIN, scopeBounds, type Bound } from '../../../shared/signals.ts'

export { INGEST_MARGIN }
/** Basin's own cap is 10,000 rows. */
export const HARD_LIMIT = 10_000
export const FACET_LIMIT = 20
export const TRACE_LIMIT = 5000
/** A trace lookup searches ± this around a time hint (a span's or log's ts). */
export const TRACE_WINDOW_MS = 60 * 60_000
/** Given the root span's ts and duration, a lookup searches [ts − before, ts + duration + after): skew, late children. */
export const TRACE_ROOT_PAD = { beforeMs: 2 * 60_000, afterMs: 5 * 60_000 } as const
/** A root duration a trace lookup takes (longer: pass a hint only). */
export const TRACE_ROOT_MAX_MS = 24 * 60 * 60_000

export type Ctx = { projectId: string; now: number; namespace: string }
/** One project or several, for the queries of insights.ts alone: everything here takes one. The ids come from D1. */
export type ProjectsCtx = Omit<Ctx, 'projectId'> & { projectIds: readonly string[] }
export type Compiled = { sql: string; from: number; to: number }

export class CompileError extends Error {}

// --- quoting ---
export const ident = (s: string) => '"' + s.replace(/"/g, '""') + '"'
/** Single quotes doubled; nothing else is special in a standard SQL string (backslashes are literal). */
export const str = (s: string) => {
  if (/[\u0000]/.test(s)) throw new CompileError('NUL in a string')
  return "'" + s.replace(/'/g, "''") + "'"
}
export const num = (n: number) => {
  if (!Number.isFinite(n)) throw new CompileError('not a finite number')
  return String(n)
}
export const rfc3339 = (ms: number) => new Date(ms).toISOString()
export const ts = (ms: number) => `TIMESTAMP ${str(rfc3339(ms))}`
const lit = (v: string | number | boolean) => (typeof v === 'string' ? str(v) : typeof v === 'number' ? num(v) : v ? 'TRUE' : 'FALSE')

export const NS_RE = /^[a-z_][a-z0-9_]{0,62}$/
export const table = (signal: Signal, ns: string) => {
  if (!NS_RE.test(ns)) throw new CompileError('bad namespace')
  return `${ident(ns)}.${ident(STREAM[signal].name)}`
}

// --- field expressions ---
export { JSON_GET_MAX_BYTES }
/** A json read on `col` (SQL), NULL when the document is over JSON_GET_MAX_BYTES: Basin would fail the whole query. */
export const guardJson = (col: string, read: string) => `CASE WHEN octet_length(${col}) <= ${JSON_GET_MAX_BYTES} THEN ${read} END`

type Want = 'string' | 'number' | 'bool' | 'text'
/** A field as SQL. json fields are extracted by the type the caller wants ('text' = any value as text, for grouping). */
function expr(ref: FieldRef, want: Want = 'string'): string {
  if (ref.kind === 'column') return ident(ref.name)
  const fn = { string: 'json_get_str', number: 'json_get_float', bool: 'json_get_bool', text: 'json_as_text' }[want]
  const col = ident(ref.column)
  return guardJson(col, `${fn}(${col}, ${str(ref.key)})`)
}
const field = (signal: Signal, f: string): FieldRef => {
  const ref = parseField(signal, f)
  if (!ref) throw new CompileError(`unknown field ${f}`)
  return ref
}
const wantOf = (v: unknown): Want => (typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'bool' : 'string')

function filterSql(signal: Signal, f: Filter): string {
  const ref = field(signal, f.field)
  if (f.op === 'exists') {
    const present = f.value !== false
    if (ref.kind === 'json') {
      // an oversized document has no keys, as a missing one (json_contains(NULL, k) is false)
      const col = ident(ref.column)
      return `${present ? '' : 'NOT '}COALESCE(${guardJson(col, `json_contains(${col}, ${str(ref.key)})`)}, FALSE)`
    }
    return `${ident(ref.name)} IS ${present ? 'NOT ' : ''}NULL`
  }
  const v = f.value!
  const values = Array.isArray(v) ? v : [v]
  const isTs = ref.kind === 'column' && ref.type === 'timestamp'
  const l = (x: string | number | boolean) => (isTs ? `TIMESTAMP ${str(x as string)}` : lit(x))
  const e = expr(ref, wantOf(values[0]))
  switch (f.op) {
    case 'eq':
      return `${e} = ${l(values[0])}`
    // absent counts as not equal
    case 'neq':
      return `(${e} IS NULL OR ${e} <> ${l(values[0])})`
    case 'in':
      return `${e} IN (${values.map(l).join(', ')})`
    case 'not_in':
      return `(${e} IS NULL OR ${e} NOT IN (${values.map(l).join(', ')}))`
    // case-insensitive substring
    case 'contains':
      return `strpos(lower(${e}), ${str(String(values[0]).toLowerCase())}) > 0`
    case 'starts_with':
      return `starts_with(${e}, ${str(String(values[0]))})`
    case 'gt':
      return `${e} > ${l(values[0])}`
    case 'gte':
      return `${e} >= ${l(values[0])}`
    case 'lt':
      return `${e} < ${l(values[0])}`
    case 'lte':
      return `${e} <= ${l(values[0])}`
  }
}

export { SEARCH_COLUMN }

const OP_SQL = { gte: '>=', lt: '<' } as const
/** One bound as SQL; a single project is `=` (what EXPLAIN shows pruning on, scripts/explain.ts). */
const boundSql = (b: Bound) =>
  b.column === 'project_id' ? (b.value.length === 1 ? `${ident(b.column)} = ${str(b.value[0])}` : `${ident(b.column)} IN (${b.value.map(str).join(', ')})`) : `${ident(b.column)} ${OP_SQL[b.op]} ${ts(b.value)}`

/** project, ts window, __ingest_ts window (shared/signals.ts scopeBounds): on every query. */
export const scope = (ctx: Ctx, from: number, to: number): string[] => scopeProjects({ projectIds: [ctx.projectId], now: ctx.now }, from, to)

/** The same bounds over several projects (insights.ts). None is an error: without projects there is no query to run. */
export function scopeProjects(ctx: Pick<ProjectsCtx, 'projectIds' | 'now'>, from: number, to: number): string[] {
  if (!ctx.projectIds.length || !ctx.projectIds.every(Boolean)) throw new CompileError('no project')
  if (!(to > from)) throw new CompileError('empty window')
  return scopeBounds(ctx.projectIds, { from, to }, ctx.now).map(boundSql)
}

/** The signal's error rule (shared/signals.ts ERROR_WHEN) as SQL. */
export function errorSql(signal: Signal): string {
  const e = ERROR_WHEN[signal]
  if (!e) throw new CompileError(`${signal} have no errors`)
  return filterSql(signal, e)
}

/** The query's own conditions (filters, then search), without the scope: what the tail's matcher mirrors. */
export function filterClauses(q: Pick<Query, 'signal' | 'filters' | 'search'>): string[] {
  const w = q.filters.map((f) => filterSql(q.signal, f))
  if (q.search) w.push(`strpos(lower(${ident(SEARCH_COLUMN[q.signal])}), ${str(q.search.toLowerCase())}) > 0`)
  return w
}

function where(q: Pick<Query, 'signal' | 'filters' | 'search'>, ctx: Ctx, from: number, to: number, extra: string[] = []): string {
  const w = [...scope(ctx, from, to), ...filterClauses(q), ...extra]
  return 'WHERE ' + w.join('\n  AND ')
}

export const limit = (n: number, cap = MAX_LIMIT) => `LIMIT ${Math.max(1, Math.min(Math.floor(n), cap, HARD_LIMIT))}`

/** Every column a row view needs (the stream schema minus project_id). */
export const rowColumns = (signal: Signal) => [...Object.keys(COLUMNS[signal]), ...JSON_COLUMNS[signal]]
const selectRows = (signal: Signal) => rowColumns(signal).map(ident).join(', ')

function aggSql(signal: Signal, fn: AggFn, f?: string): string {
  if (fn === 'count') return 'COUNT(*)'
  if (fn === 'error_ratio') {
    if (!ERROR_WHEN[signal]) throw new CompileError('error_ratio is for logs and spans')
    return `AVG(CASE WHEN ${errorSql(signal)} THEN 1.0 ELSE 0.0 END)`
  }
  if (!f) throw new CompileError(`${fn} needs a field`)
  const ref = field(signal, f)
  if (fn === 'count_distinct') return `approx_distinct(${expr(ref, 'text')})`
  const e = expr(ref, 'number')
  if (fn === 'avg' || fn === 'min' || fn === 'max' || fn === 'sum') return `${fn.toUpperCase()}(${e})`
  return `approx_percentile_cont(${e}, ${Number(fn.slice(1)) / 100})`
}

// --- the query shapes ---

/** Rows (no agg) or an aggregate table (agg, optional groupBy). */
export function compileQuery(q: Query, ctx: Ctx): Compiled {
  const { from, to } = resolveRange(q.timeRange, ctx.now)
  const t = table(q.signal, ctx.namespace)
  if (!q.agg) {
    const ob = q.orderBy ? field(q.signal, q.orderBy.field) : null
    const order = ob ? `${expr(ob, ob.kind === 'json' ? 'text' : 'string')} ${q.orderBy!.dir === 'asc' ? 'ASC' : 'DESC'}` : `${ident('ts')} DESC`
    return { from, to, sql: `SELECT ${selectRows(q.signal)}\nFROM ${t}\n${where(q, ctx, from, to)}\nORDER BY ${order}\n${limit(q.limit)}` }
  }
  const groups = (q.groupBy ?? []).map((g) => `${expr(field(q.signal, g), 'text')} AS ${ident(g)}`)
  const select = [...groups, `${aggSql(q.signal, q.agg.fn, q.agg.field)} AS ${ident('value')}`].join(', ')
  const groupBy = groups.length ? `\nGROUP BY ${groups.map((_, i) => i + 1).join(', ')}` : ''
  const order = q.orderBy ? `${ident(q.orderBy.field)} ${q.orderBy.dir === 'asc' ? 'ASC' : 'DESC'}` : `${ident('value')} DESC`
  return { from, to, sql: `SELECT ${select}\nFROM ${t}\n${where(q, ctx, from, to)}${groupBy}\nORDER BY ${order}\n${limit(q.limit)}` }
}

/** Bucket sizes a histogram may use, in seconds. */
export const BUCKETS = [1, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400]
/** The smallest bucket that keeps the window to about `target` buckets or fewer. */
export const pickBucket = (windowMs: number, target = 60) => BUCKETS.find((b) => (windowMs / 1000) / b <= target) ?? BUCKETS[BUCKETS.length - 1]
/** Series per histogram (groupBy[0] values) for low-cardinality columns are capped by the row LIMIT: buckets × this. */
export const MAX_SERIES = 12
/** Columns with a handful of values: stacked as they are. Any other series field goes through a top-N pass. */
export const LOW_CARDINALITY = new Set(['severity', 'status', 'kind', 'type', 'http_method', 'temporality'])
/** Series a top-N histogram keeps by row count over the window; the rest are summed into one `other` series per bucket. */
export const TOP_SERIES = 8

export type Histogram = Compiled & { bucketSeconds: number; topN: number | null }

/**
 * Counts (or q.agg) per date_bin bucket, split by q.groupBy[0] when given. A high-cardinality series field would
 * overflow the row LIMIT and lose buckets silently, so it gets a top-N CTE (by rows in the window, nulls left out)
 * joined back: rows carry the series value, or null with `other` true for everything outside the top N (and null with
 * `other` false where the field is absent). That costs a second scan.
 */
export function compileHistogram(q: Query, ctx: Ctx, target = 60): Histogram {
  const { from, to } = resolveRange(q.timeRange, ctx.now)
  const bucketSeconds = pickBucket(to - from, target)
  const bucket = `date_bin(INTERVAL '${bucketSeconds} seconds', ${ident('ts')}, ${ts(0)})`
  const g = q.groupBy?.[0]
  const value = `${aggSql(q.signal, q.agg?.fn ?? 'count', q.agg?.field)} AS ${ident('value')}`
  const buckets = Math.ceil((to - from) / 1000 / bucketSeconds) + 1
  const t = table(q.signal, ctx.namespace)
  const gRef = g ? field(q.signal, g) : null
  if (!g || !gRef || (gRef.kind === 'column' && LOW_CARDINALITY.has(gRef.name))) {
    const select = [`${bucket} AS ${ident('bucket')}`, ...(g && gRef ? [`${expr(gRef, 'text')} AS ${ident(g)}`] : []), value]
    const sql = `SELECT ${select.join(', ')}\nFROM ${t}\n${where(q, ctx, from, to)}\nGROUP BY ${g ? '1, 2' : '1'}\nORDER BY 1\n${limit(buckets * (g ? MAX_SERIES : 1), HARD_LIMIT)}`
    return { from, to, sql, bucketSeconds, topN: null }
  }
  const e = expr(gRef, 'text')
  const top = ident('top')
  const s = `${top}.${ident('s')}`
  const cte = `WITH ${top} AS (\nSELECT ${e} AS ${ident('s')}\nFROM ${t}\n${where(q, ctx, from, to, [`${e} IS NOT NULL`])}\nGROUP BY 1\nORDER BY COUNT(*) DESC\n${limit(TOP_SERIES, TOP_SERIES)}\n)\n`
  const select = [`${bucket} AS ${ident('bucket')}`, `${s} AS ${ident(g)}`, `(${s} IS NULL AND ${e} IS NOT NULL) AS ${ident('other')}`, value]
  const sql = `${cte}SELECT ${select.join(', ')}\nFROM ${t}\nLEFT JOIN ${top} ON ${e} = ${s}\n${where(q, ctx, from, to)}\nGROUP BY 1, 2, 3\nORDER BY 1\n${limit(buckets * (TOP_SERIES + 2), HARD_LIMIT)}`
  return { from, to, sql, bucketSeconds, topN: TOP_SERIES }
}

/**
 * A monitor's chart. `top` is the evaluator's query (agg, at most one groupBy, its order and limit) over one window; the
 * series is the same aggregate per `bucketMs` bucket over `range`, for `top`'s groups only, so the chart shows the groups
 * an evaluation of that window looks at. Buckets start at `range.from`: each one is a window the monitor could evaluate.
 * The group is matched as text, null included (`IS NOT DISTINCT FROM`), as the evaluator reads it.
 */
export function compileSeries(top: Query, range: { from: number; to: number }, ctx: Ctx, bucketMs: number): Histogram {
  if (!top.agg) throw new CompileError('a series needs an agg')
  const bucketSeconds = bucketMs / 1000
  if (!Number.isInteger(bucketSeconds) || bucketSeconds < 1) throw new CompileError('bad bucket')
  const { from, to } = range
  const buckets = Math.ceil((to - from) / bucketMs)
  const bucket = `date_bin(INTERVAL '${bucketSeconds} seconds', ${ident('ts')}, ${ts(from)})`
  const value = `${aggSql(top.signal, top.agg.fn, top.agg.field)} AS ${ident('value')}`
  const t = table(top.signal, ctx.namespace)
  const g = top.groupBy?.[0]
  if (!g) {
    const sql = `SELECT ${bucket} AS ${ident('bucket')}, ${value}\nFROM ${t}\n${where(top, ctx, from, to)}\nGROUP BY 1\nORDER BY 1\n${limit(buckets, HARD_LIMIT)}`
    return { from, to, sql, bucketSeconds, topN: null }
  }
  if ((top.groupBy?.length ?? 0) > 1) throw new CompileError('a series takes one groupBy')
  const n = top.limit ?? MAX_LIMIT
  const e = expr(field(top.signal, g), 'text')
  // the evaluator's query as it runs, then its groups under a name no stream column has
  const s = `${ident('top')}.${ident('s')}`
  const cte = `WITH ${ident('measured')} AS (\n${compileQuery(top, ctx).sql}\n), ${ident('top')} AS (\nSELECT ${ident(g)} AS ${ident('s')} FROM ${ident('measured')}\n)\n`
  const sql = `${cte}SELECT ${bucket} AS ${ident('bucket')}, ${s} AS ${ident(g)}, ${value}\nFROM ${t}\nJOIN ${ident('top')} ON ${e} IS NOT DISTINCT FROM ${s}\n${where(top, ctx, from, to)}\nGROUP BY 1, 2\nORDER BY 1\n${limit(buckets * n, HARD_LIMIT)}`
  return { from, to, sql, bucketSeconds, topN: n }
}

/** Top values of one field in the window (with the query's filters, if any). */
export function compileFacet(q: Pick<Query, 'signal' | 'timeRange' | 'filters' | 'search'>, f: string, ctx: Ctx, n = FACET_LIMIT): Compiled {
  const { from, to } = resolveRange(q.timeRange, ctx.now)
  const e = expr(field(q.signal, f), 'text')
  return {
    from,
    to,
    sql: `SELECT ${e} AS ${ident('value')}, COUNT(*) AS ${ident('count')}\nFROM ${table(q.signal, ctx.namespace)}\n${where(q, ctx, from, to, [`${e} IS NOT NULL`])}\nGROUP BY 1\nORDER BY 2 DESC\n${limit(n, 100)}`,
  }
}

export const TRACE_ID_RE = /^[0-9a-f]{32}$/

/**
 * Every span of one trace. With the root span's duration (`atMs` is then the root's ts) the window is the root's
 * [ts − TRACE_ROOT_PAD.before, ts + duration + TRACE_ROOT_PAD.after); otherwise ± TRACE_WINDOW_MS around the hint.
 */
export function compileTrace(traceId: string, atMs: number, ctx: Ctx, rootDurationMs?: number): Compiled {
  if (!TRACE_ID_RE.test(traceId)) throw new CompileError('bad trace id')
  if (rootDurationMs !== undefined && !(rootDurationMs >= 0 && rootDurationMs <= TRACE_ROOT_MAX_MS)) throw new CompileError('bad root duration')
  const root = rootDurationMs !== undefined
  const from = root ? atMs - TRACE_ROOT_PAD.beforeMs : atMs - TRACE_WINDOW_MS
  const to = Math.min(root ? Math.ceil(atMs + rootDurationMs + TRACE_ROOT_PAD.afterMs) : atMs + TRACE_WINDOW_MS, ctx.now + 60_000)
  const w = [...scope(ctx, from, to), `${ident('trace_id')} = ${str(traceId)}`]
  return { from, to, sql: `SELECT ${selectRows('spans')}\nFROM ${table('spans', ctx.namespace)}\nWHERE ${w.join('\n  AND ')}\nORDER BY ${ident('ts')} ASC\n${limit(TRACE_LIMIT, TRACE_LIMIT)}` }
}

/** Most trace ids one error lookup takes (a page of the Traces list). */
export const TRACE_ERRORS_MAX = 200
/** Child spans can start after their root's window ends: the lookup reaches this far past it. */
export const TRACE_ERRORS_PAD_MS = 5 * 60_000

/**
 * Of these traces, the ones with an ERROR span in [from, to + pad): one row per trace id. `roots` is the span of the
 * listed root spans (`rootsWindow`, shared/query/url.ts: the earliest root's ts to the latest root's end), not the
 * page's range, so a narrow page of traces scans only their minutes.
 */
export function compileTraceErrors(traceIds: string[], roots: { from: number; to: number }, ctx: Ctx): Compiled {
  const ids = [...new Set(traceIds)]
  if (!ids.length || ids.length > TRACE_ERRORS_MAX) throw new CompileError(`1 to ${TRACE_ERRORS_MAX} trace ids`)
  if (ids.some((id) => !TRACE_ID_RE.test(id))) throw new CompileError('bad trace id')
  const { from } = roots
  const to = roots.to + TRACE_ERRORS_PAD_MS
  const w = [...scope(ctx, from, to), errorSql('spans'), `${ident('trace_id')} IN (${ids.map(str).join(', ')})`]
  return { from, to, sql: `SELECT ${ident('trace_id')}\nFROM ${table('spans', ctx.namespace)}\nWHERE ${w.join('\n  AND ')}\nGROUP BY 1\n${limit(ids.length, TRACE_ERRORS_MAX)}` }
}

export const SERVICES_LIMIT = 200

/** Per service: span count, errors and latency (spans), and log count and errors (logs). Two queries, run together. */
export function compileServices(range: { from: number; to: number }, ctx: Ctx): { spans: string; logs: string } {
  const { from, to } = range
  const sw = scope(ctx, from, to).join('\n  AND ')
  const lw = scope(ctx, from, to).join('\n  AND ')
  const s = ident('service')
  return {
    spans:
      `SELECT ${s}, COUNT(*) AS ${ident('spans')}, SUM(CASE WHEN ${errorSql('spans')} THEN 1 ELSE 0 END) AS ${ident('errors')}, ` +
      `approx_percentile_cont(${ident('duration_ns')}, 0.5) AS ${ident('p50_ns')}, approx_percentile_cont(${ident('duration_ns')}, 0.95) AS ${ident('p95_ns')}\n` +
      `FROM ${table('spans', ctx.namespace)}\nWHERE ${sw}\nGROUP BY 1\nORDER BY 2 DESC\n${limit(SERVICES_LIMIT, SERVICES_LIMIT)}`,
    logs:
      `SELECT ${s}, COUNT(*) AS ${ident('logs')}, SUM(CASE WHEN ${errorSql('logs')} THEN 1 ELSE 0 END) AS ${ident('errors')}\n` +
      `FROM ${table('logs', ctx.namespace)}\nWHERE ${lw}\nGROUP BY 1\nORDER BY 2 DESC\n${limit(SERVICES_LIMIT, SERVICES_LIMIT)}`,
  }
}

/** Most event names one catalogue lists. */
export const EVENTS_LIMIT = 200

/** Per event name (a log record with one is an event): count, errors, how many services sent it, when it was last seen. */
export function compileEvents(range: { from: number; to: number }, ctx: Ctx): Compiled {
  const { from, to } = range
  const e = ident('event_name')
  return {
    from,
    to,
    sql:
      `SELECT ${e} AS ${ident('name')}, COUNT(*) AS ${ident('count')}, SUM(CASE WHEN ${errorSql('logs')} THEN 1 ELSE 0 END) AS ${ident('errors')}, ` +
      `approx_distinct(${ident('service')}) AS ${ident('services')}, MAX(${ident('ts')}) AS ${ident('last_seen')}\n` +
      `FROM ${table('logs', ctx.namespace)}\nWHERE ${[...scope(ctx, from, to), `${e} IS NOT NULL`].join('\n  AND ')}\nGROUP BY 1\nORDER BY 2 DESC\n${limit(EVENTS_LIMIT, EVENTS_LIMIT)}`,
  }
}
