// Explorer and Traces state ↔ the URL's query string, so a search is shareable and back/forward replays it.
//   ?project=demo&signal=spans&last=15m | from=<ms>&to=<ms>
//   &f=service~eq~"api"&f=http_status~gte~500   (field ~ op ~ JSON value; `~` can't appear in a field)
//   &q=timeout   &agg=p95:duration_ns&by=service,http_route   &all=1 (Traces: every span, not just roots)
//   &cols=ts,service,attr.user.id   (results table columns; absent = the user's own)
// Anything that doesn't parse is dropped, never thrown: a hand-edited link still opens.
import { AGG_FNS, OPS, parseField, type AggFn, type Filter, type Op, type QueryInput, type Signal, type TimeRange } from './ast.ts'
import { DEFAULT_RANGE, rangeFromSearch } from './range.ts'
import { colsParam, parseColsParam } from '../columns.ts'

export { DEFAULT_RANGE }

export type ExplorerSignal = Extract<Signal, 'logs' | 'spans'>

export type ExplorerState = {
  project?: string
  signal: ExplorerSignal
  range: TimeRange
  filters: Filter[]
  search: string
  /** aggregate mode when set */
  agg?: { fn: AggFn; field?: string }
  groupBy: string[]
  /** Traces list: every span instead of root spans only */
  allSpans?: boolean
  /** results table columns from the link (`shared/columns.ts`); absent = the remembered ones */
  columns?: string[]
}

export const defaultState = (signal: ExplorerSignal = 'logs'): ExplorerState => ({ signal, range: DEFAULT_RANGE, filters: [], search: '', groupBy: [] })

const SEP = '~'

export function encodeFilter(f: Filter): string {
  return [f.field, f.op, f.value === undefined ? '' : JSON.stringify(f.value)].join(SEP)
}

export function decodeFilter(s: string, signal: Signal): Filter | null {
  const i = s.indexOf(SEP)
  const j = i < 0 ? -1 : s.indexOf(SEP, i + 1)
  if (j < 0) return null
  const field = s.slice(0, i)
  const op = s.slice(i + 1, j) as Op
  const raw = s.slice(j + 1)
  if (!parseField(signal, field) || !OPS.includes(op)) return null
  if (raw === '') return op === 'exists' ? { field, op } : null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  const scalar = (v: unknown) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean'
  if (Array.isArray(value) ? !value.length || !value.every((v) => typeof v === 'string' || typeof v === 'number') : !scalar(value)) return null
  return { field, op, value: value as Filter['value'] }
}

export function parseState(search: string | URLSearchParams, fallbackSignal: ExplorerSignal = 'logs'): ExplorerState {
  const p = typeof search === 'string' ? new URLSearchParams(search) : search
  const sig = p.get('signal')
  const signal: ExplorerSignal = sig === 'logs' || sig === 'spans' ? sig : fallbackSignal
  const st = defaultState(signal)
  const project = p.get('project')
  if (project && /^[a-z0-9-]{1,64}$/.test(project)) st.project = project
  st.range = rangeFromSearch(p) ?? st.range
  st.filters = p
    .getAll('f')
    .map((f) => decodeFilter(f, signal))
    .filter((f): f is Filter => !!f)
    .slice(0, 30)
  st.search = (p.get('q') ?? '').slice(0, 256)
  const agg = p.get('agg')
  if (agg) {
    const i = agg.indexOf(':')
    const fn = (i < 0 ? agg : agg.slice(0, i)) as AggFn
    const field = i < 0 ? undefined : agg.slice(i + 1)
    if (AGG_FNS.includes(fn) && (!field || parseField(signal, field))) st.agg = field ? { fn, field } : { fn }
  }
  st.groupBy = (p.get('by') ?? '')
    .split(',')
    .filter((g) => g && parseField(signal, g))
    .slice(0, 3)
  if (p.get('all') === '1') st.allSpans = true
  const cols = parseColsParam(signal, p.get('cols'))
  if (cols) st.columns = cols
  return st
}

/** The query string for a state (without `?`), defaults left out. */
export function stateToSearch(st: ExplorerState, defaultSignal: ExplorerSignal = 'logs'): string {
  const p = new URLSearchParams()
  if (st.project) p.set('project', st.project)
  if (st.signal !== defaultSignal) p.set('signal', st.signal)
  if ('last' in st.range) p.set('last', st.range.last)
  else {
    p.set('from', String(st.range.from))
    p.set('to', String(st.range.to))
  }
  for (const f of st.filters) p.append('f', encodeFilter(f))
  if (st.search) p.set('q', st.search)
  if (st.agg) p.set('agg', st.agg.field ? `${st.agg.fn}:${st.agg.field}` : st.agg.fn)
  if (st.groupBy.length) p.set('by', st.groupBy.join(','))
  if (st.allSpans) p.set('all', '1')
  if (st.columns?.length) p.set('cols', colsParam(st.columns))
  return p.toString()
}

/** Root spans only: a span without a parent. */
export const ROOT_FILTER: Filter = { field: 'parent_span_id', op: 'exists', value: false }

/** The rows query for a state. */
export function rowsQuery(st: ExplorerState, opts: { limit?: number; roots?: boolean } = {}): QueryInput {
  const filters = opts.roots && !st.allSpans ? [...st.filters, ROOT_FILTER] : st.filters
  return { signal: st.signal, timeRange: st.range, filters, ...(st.search && { search: st.search }), limit: opts.limit ?? 200 }
}

/** The aggregate table for a state in aggregate mode. */
export function aggQuery(st: ExplorerState, limit = 100): QueryInput {
  return { signal: st.signal, timeRange: st.range, filters: st.filters, ...(st.search && { search: st.search }), agg: st.agg ?? { fn: 'count' }, ...(st.groupBy.length && { groupBy: st.groupBy }), limit }
}

/** The histogram behind the results: counts stacked by severity (logs) or status (spans); in aggregate mode, the agg by the first group. */
export function histogramQuery(st: ExplorerState, opts: { roots?: boolean } = {}): QueryInput {
  const filters = opts.roots && !st.allSpans ? [...st.filters, ROOT_FILTER] : st.filters
  const base = { signal: st.signal, timeRange: st.range, filters, ...(st.search && { search: st.search }) }
  if (st.agg) return { ...base, agg: st.agg, ...(st.groupBy[0] && { groupBy: [st.groupBy[0]] }) }
  return { ...base, agg: { fn: 'count' }, groupBy: [st.signal === 'logs' ? 'severity' : 'status'] }
}

/** The state a saved query opens as. */
export function stateFromQuery(q: QueryInput, project?: string): ExplorerState {
  const signal: ExplorerSignal = q.signal === 'spans' ? 'spans' : 'logs'
  return { ...(project && { project }), signal, range: q.timeRange, filters: q.filters ?? [], search: q.search ?? '', ...(q.agg && { agg: q.agg }), groupBy: q.groupBy ?? [] }
}

/** A filter that matches one value of a field (or its absence). */
export function valueFilter(field: string, value: unknown, exclude = false): Filter {
  if (value === null || value === undefined) return { field, op: 'exists', value: exclude }
  const v = typeof value === 'number' || typeof value === 'boolean' ? value : String(value)
  return { field, op: exclude ? 'neq' : 'eq', value: v }
}

/** Adds a filter, replacing an earlier one on the same field and op. */
export function addFilter(filters: Filter[], f: Filter): Filter[] {
  return [...filters.filter((x) => !(x.field === f.field && x.op === f.op)), f]
}

/**
 * What a user typed into a filter value box, as the AST wants it. Number columns take numbers; for attributes the
 * text decides (`42` a number, `true` a boolean, `"42"` in quotes a string). in/not_in split on commas.
 */
export function parseValueInput(text: string, kind: 'string' | 'number' | 'bool' | 'timestamp' | 'json', op: Op): Filter['value'] | null {
  if (op === 'exists') return text.trim() === 'false' ? false : true
  const one = (t: string): string | number | boolean | null => {
    const s = t.trim()
    if (kind === 'number') return s !== '' && Number.isFinite(Number(s)) ? Number(s) : null
    if (kind === 'bool') return s === 'true' ? true : s === 'false' ? false : null
    if (kind === 'json') {
      if (/^".*"$/.test(s)) return s.slice(1, -1)
      if (s === 'true' || s === 'false') return s === 'true'
      if (s !== '' && /^-?\d+(\.\d+)?$/.test(s)) return Number(s)
    }
    if (kind === 'timestamp' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(s)) return null
    return s === '' ? null : s
  }
  if (op === 'in' || op === 'not_in') {
    const vs = text.split(',').map(one)
    if (!vs.length || vs.some((v) => v === null || typeof v === 'boolean')) return null
    return vs as (string | number)[]
  }
  return one(text)
}

/** A value as the value box shows it (the inverse of parseValueInput, near enough). */
export function valueText(v: Filter['value']): string {
  if (v === undefined) return ''
  if (Array.isArray(v)) return v.join(', ')
  return String(v)
}

export const OP_LABEL: Record<Op, string> = {
  eq: '=',
  neq: '≠',
  in: 'in',
  not_in: 'not in',
  contains: 'contains',
  starts_with: 'starts with',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  exists: 'exists',
}

/** The Tail's query string (without `?`): project, signal, filters, search and columns; no time range or aggregate. */
export function tailSearch(st: Pick<ExplorerState, 'project' | 'signal' | 'filters' | 'search' | 'columns'>): string {
  const p = new URLSearchParams()
  if (st.project) p.set('project', st.project)
  if (st.signal !== 'logs') p.set('signal', st.signal)
  for (const f of st.filters) p.append('f', encodeFilter(f))
  if (st.search) p.set('q', st.search)
  if (st.columns?.length) p.set('cols', colsParam(st.columns))
  return p.toString()
}

/** Explorer → Tail: the same filters, live. */
export const tailHref = (st: ExplorerState) => '/tail' + (tailSearch(st) ? '?' + tailSearch(st) : '')

/** The Explorer's page (`/` is Home). */
export const EXPLORER_PATH = '/explorer'

/** Every query-string key the Explorer reads (parseState). */
export const EXPLORER_KEYS = ['project', 'signal', 'last', 'from', 'to', 'f', 'q', 'agg', 'by', 'all', 'cols'] as const

/**
 * An old Explorer link (`/?<explorer state>`, from before Home took `/`) → the same query on /explorer; null when the
 * search carries none of the Explorer's keys (plain Home).
 */
export function legacyExplorerRedirect(search: string): string | null {
  const p = new URLSearchParams(search)
  return EXPLORER_KEYS.some((k) => p.has(k)) ? `${EXPLORER_PATH}?${p}` : null
}

/** Tail → Explorer: the same filters, no range (the Explorer uses the remembered one). */
export function explorerHref(st: Pick<ExplorerState, 'project' | 'signal' | 'filters' | 'search' | 'columns'>): string {
  const p = new URLSearchParams(stateToSearch({ ...defaultState(st.signal), project: st.project, filters: st.filters, search: st.search, columns: st.columns }))
  p.delete('last')
  return `${EXPLORER_PATH}?${p}`
}

type SpanTimes = { ts?: unknown; duration_ns?: unknown }
const startMs = (r: SpanTimes) => (typeof r.ts === 'string' ? Date.parse(r.ts) : typeof r.ts === 'number' ? r.ts : NaN)
const durationMs = (r: SpanTimes) => (typeof r.duration_ns === 'number' && r.duration_ns >= 0 ? r.duration_ns / 1e6 : 0)

/**
 * The time a page of root spans covers: the earliest root's ts to the latest root's end (ts + duration), whole ms, at
 * least 1 ms. What the Traces page sends to `/api/traces/errors` (the lookup adds its pad); null with no times.
 */
export function rootsWindow(roots: SpanTimes[]): { from: number; to: number } | null {
  let from = Infinity
  let to = -Infinity
  for (const r of roots) {
    const t = startMs(r)
    if (!Number.isFinite(t)) continue
    from = Math.min(from, t)
    to = Math.max(to, t + durationMs(r))
  }
  if (!Number.isFinite(from)) return null
  return { from: Math.floor(from), to: Math.max(Math.ceil(to), Math.floor(from) + 1) }
}

/**
 * A trace page: `/traces/:id?project=&ts=<ms>&span=<id>&dur=<ms>`. `ts` is a span's or log's time; `dur` is set only
 * from a root span (no parent) with a duration, and then the page searches just the root's minutes, not ± 1 h.
 */
export function traceHref(traceId: string, row: SpanTimes & { span_id?: unknown; parent_span_id?: unknown }, project: string | null, opts: { span?: boolean } = {}): string {
  const p = new URLSearchParams()
  if (project) p.set('project', project)
  const ms = startMs(row)
  if (Number.isFinite(ms)) {
    p.set('ts', String(Math.floor(ms)))
    if (!row.parent_span_id && typeof row.duration_ns === 'number' && row.duration_ns >= 0) p.set('dur', String(Math.ceil(durationMs(row))))
  }
  if (opts.span && typeof row.span_id === 'string' && row.span_id) p.set('span', row.span_id)
  return `/traces/${traceId}?${p}`
}

/** A trace page's query string: the time hint (null when absent or bad), the root's duration (only with a hint), the span. */
export function parseTraceSearch(search: string): { ts: number | null; durMs?: number; span: string | null } {
  const p = new URLSearchParams(search)
  const t = p.get('ts')
  const d = p.get('dur')
  const ts = t && /^\d+$/.test(t) ? Number(t) : null
  const durMs = ts !== null && d && /^\d+$/.test(d) ? Number(d) : undefined
  return { ts, ...(durMs !== undefined && { durMs }), span: p.get('span') }
}
