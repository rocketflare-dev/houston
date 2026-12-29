// A query command's arguments → what it asks the API, and what it keeps of the answer. Apart from the command so that
// anything else taking the same arguments sends the same requests. Bad input is a CliSyntaxError.
import { canonicalField, DEFAULT_LIMIT, MAX_LIMIT, querySchema, resolveRange, type QueryInput, type Signal, type TimeRange } from './ast.ts'
import { CliSyntaxError, isFilterArg, parseAgg, parseFieldList, parseFilters, parseTimeRange } from './cli-filters.ts'
import type { Row, RowsResponse } from './responses.ts'
import { aggQuery, histogramQuery, rowsQuery, type ExplorerSignal, type ExplorerState } from './url.ts'

export type WindowArgs = { since?: string; from?: string; to?: string }
export type QueryArgs = WindowArgs & { search?: string; limit?: string; signal?: string; by?: string; fields?: string; roots?: boolean }

/** Events are sparse, so they get a wider default window than a search. */
export const EVENTS_SINCE = '24h'

/** `facets`, `services`: how far back they look. */
export const LOOKBACK = '1h'

const hasWindow = (o: WindowArgs) => !!(o.since || o.from || o.to)
/** The arguments with a window: the last `since` when they state none. */
export const withWindow = <T extends WindowArgs>(o: T, since: string): T => (hasWindow(o) ? o : { ...o, since })
/** A range as the API's query string takes it. */
export const windowParams = (r: TimeRange): Record<string, string> => ('last' in r ? { last: r.last } : { from: String(r.from), to: String(r.to) })

export function signalOf(s: string | undefined): ExplorerSignal {
  if (s === undefined || s === 'logs' || s === 'spans') return s ?? 'logs'
  throw new CliSyntaxError(`--signal ${s}: logs or spans`)
}

/** The Explorer's state for the arguments: filters, free words as the search, the time range, agg and group-by. */
export function stateFrom(signal: ExplorerSignal, args: readonly string[], o: QueryArgs, more: { project?: string; agg?: string } = {}): ExplorerState {
  const words = args.filter((a) => !isFilterArg(a))
  const search = o.search ?? words.join(' ')
  return {
    project: more.project,
    signal,
    range: parseTimeRange(o),
    filters: parseFilters(signal, args.filter(isFilterArg)),
    search,
    ...(more.agg && { agg: parseAgg(signal, more.agg) }),
    groupBy: parseFieldList(signal, o.by),
  }
}

export function limitOf(o: { limit?: string }, def: number): number {
  if (o.limit === undefined) return def
  const n = Number(o.limit)
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) throw new CliSyntaxError(`--limit: 1 to ${MAX_LIMIT}`)
  return n
}

/** Checks the AST before any request, so a mistake is explained in full. */
export function checked(q: QueryInput): QueryInput {
  const p = querySchema.safeParse(q)
  if (!p.success) throw new CliSyntaxError(`Invalid query: ${p.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ')}`)
  return q
}

// --- the query of each command (`checked` is the caller's, just before it asks) ---

/** `logs`, `spans`, `events <name>`: rows, of root spans only with `roots`. */
export const rowsFrom = (st: ExplorerState, o: QueryArgs): QueryInput => rowsQuery(st, { limit: limitOf(o, DEFAULT_LIMIT), roots: st.signal === 'spans' && !!o.roots })
/** `count`, `agg`. */
export const aggFrom = (st: ExplorerState, o: QueryArgs): QueryInput => aggQuery(st, limitOf(o, DEFAULT_LIMIT))

/** `histogram`: stacked by severity or status, by the first `--by` field, or (`total`) not at all. */
export function histogramFrom(st: ExplorerState, o: { total?: boolean }): QueryInput {
  const q = histogramQuery(st)
  if (o.total) return { ...q, groupBy: undefined }
  return st.groupBy.length && !st.agg ? { ...q, groupBy: [st.groupBy[0]] } : q
}

/** `events <name> [filters]` as the arguments of a logs search. */
export function eventArgs(name: string, args: readonly string[]): string[] {
  if (isFilterArg(name)) throw new CliSyntaxError(`${name}: name the event first, then filters (or use \`houston logs 'event_name?' ${name}\`)`)
  return [`event_name=${JSON.stringify(name)}`, ...args]
}

// --- what is kept of the rows ---

/** A row's value for a field: columns as they are, attr./res. keys from the json columns. */
export function fieldValue(signal: Signal, row: Row, field: string): unknown {
  const f = canonicalField(signal, field)
  const m = /^(attr|res)\.(.+)$/.exec(f)
  if (m) return (row[m[1] === 'attr' ? 'attributes' : 'resource'] as Row | undefined)?.[m[2]]
  return row[f]
}

/** Rows with only these fields (null where a row has none); all of them for an empty list. */
export const pick = (signal: Signal, rows: Row[], fields: readonly string[]): Row[] =>
  fields.length ? rows.map((r) => Object.fromEntries(fields.map((f) => [f, fieldValue(signal, r, f) ?? null]))) : rows

/** The answer to `q` with its rows trimmed to `fields`; an aggregate's are left alone. */
export const pickRows = (q: QueryInput, r: RowsResponse, fields: readonly string[]): RowsResponse => ({ ...r, rows: q.agg ? r.rows : pick(q.signal, r.rows, fields) })

// --- traces ---

/** `trace`: the time hint and the root span's duration, as the API takes them. */
export function traceParams(o: { ts?: string; dur?: string }): { ts?: string; dur?: string } {
  if (o.dur !== undefined && (!o.ts || !/^\d+(\.\d+)?$/.test(o.dur))) throw new CliSyntaxError('--dur takes a duration in ms, with --ts (the root span’s ts).')
  return { ts: o.ts, dur: o.dur }
}

/** Where a trace's logs are: a minute either side of its spans (epoch ms). */
export function traceLogsWindow(spans: readonly Row[]): { from: number; to: number } {
  const start = Math.min(...spans.map((s) => Date.parse(String(s.ts))))
  const end = Math.max(...spans.map((s) => Date.parse(String(s.ts)) + Number(s.duration_ns ?? 0) / 1e6))
  return { from: start - 60_000, to: Math.ceil(end) + 60_000 }
}

/** `trace-errors`: the ids, and the window their root spans are in (the last hour unless stated). */
export const traceErrorsBody = (ids: readonly string[], o: WindowArgs, now = Date.now()) => ({
  traceIds: ids.map((x) => x.toLowerCase()),
  ...resolveRange(parseTimeRange(withWindow(o, '1h'), now), now),
})

// --- saved queries and ask ---

type SavedArgs = QueryArgs & { agg?: string }

/** The query to save: rows, or an aggregate with `agg`. */
export function savedQuery(signal: string, args: readonly string[], o: SavedArgs): QueryInput {
  const st = stateFrom(signalOf(signal), args, o, { agg: o.agg })
  return checked(st.agg ? aggFrom(st, o) : rowsFrom(st, o))
}

/** A new name, or with `signal` a new query. */
export function savedPatch(args: readonly string[], o: SavedArgs & { name?: string }): { name?: string; query?: QueryInput } {
  if (!o.name && !o.signal) throw new CliSyntaxError('Give --name, or --signal with the new query.')
  return { ...(o.name && { name: o.name }), ...(o.signal && { query: savedQuery(o.signal, args, o) }) }
}

/** By id, else by name in any case. */
export const findSaved = <T extends { id: string; name: string }>(list: readonly T[], ref: string): T | undefined =>
  list.find((x) => x.id === ref) ?? list.find((x) => x.name.toLowerCase() === ref.toLowerCase())

/** A saved or proposed query, with a stated limit instead of its own. */
export const withLimit = (q: QueryInput, o: { limit?: string }): QueryInput => ({ ...q, ...(o.limit && { limit: limitOf(o, DEFAULT_LIMIT) }) })

/** `ask`: without a signal or a window the model picks. */
export function askBody(question: string, o: WindowArgs & { signal?: string }, timeZone: string) {
  const timeRange = hasWindow(o) ? parseTimeRange(o) : undefined
  return { question, ...(o.signal && { signal: signalOf(o.signal) }), ...(timeRange && { timeRange }), timeZone }
}
