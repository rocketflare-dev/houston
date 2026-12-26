// Search: logs, spans, count, agg, histogram, facets, services, events, trace, trace-errors, saved, ask. Filters are
// `field<op>value` arguments (shared/query/cli-filters.ts); other words become the free-text search.
import chalk from 'chalk'
import type { Command } from 'commander'
import { canonicalField, querySchema, resolveRange, SEARCH_COLUMN, type QueryInput, type Signal } from '../../../shared/query/ast.ts'
import type { EventsResponse, FacetsResponse, HistogramResponse, QueryMeta, Row, RowsResponse, ServicesResponse, TraceErrorsResponse, TraceResponse } from '../../../shared/query/responses.ts'
import { ATTRS, columnLabel, DEFAULT_COLUMNS, visibleColumns } from '../../../shared/columns.ts'
import { cliCommand, formatFilter, isFilterArg, parseAgg, parseFieldList, parseFilters, parseTimeRange, CliSyntaxError } from '../../../shared/query/cli-filters.ts'
import { aggQuery, EXPLORER_PATH, histogramQuery, rowsQuery, stateToSearch, type ExplorerSignal, type ExplorerState } from '../../../shared/query/url.ts'
import { formatBytes, formatCount, formatDuration, formatPercent } from '../../../shared/format.ts'
import { CATEGORY_INFO, spanCategory } from '../../../shared/span-types.ts'
import { isError } from '../../../shared/signals.ts'
import { layoutWaterfall } from '../../../shared/waterfall.ts'
import { ApiError } from '../api.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { cell, day, dur, inert, severityStyle, statusStyle, table, when, type Column } from '../output.ts'

const enc = encodeURIComponent

export type QueryOpts = { search?: string; since?: string; from?: string; to?: string; limit?: string; url?: boolean; signal?: string; by?: string; fields?: string; roots?: boolean }

/** The options every query command takes. */
export function queryOptions(cmd: Command, o: { signal?: boolean; limit?: boolean } = {}) {
  cmd
    .option('--search <text>', 'free text: a substring of the body (logs) or span name')
    .option('--since <duration>', 'the last 15m, 2h, 1d… (default 15m)')
    .option('--from <time>', 'start: ISO time, epoch ms, or a duration ago (2h)')
    .option('--to <time>', 'end (default now)')
    .option('--url', 'print the Explorer link for this query instead of running it')
  if (o.signal !== false) cmd.option('--signal <signal>', 'logs or spans', 'logs')
  if (o.limit !== false) cmd.option('--limit <n>', 'rows (max 1000)')
  return cmd
}

const toInvalid = <T,>(fn: () => T): T => {
  try {
    return fn()
  } catch (e) {
    if (e instanceof CliSyntaxError) throw new CliError(e.message, { exitCode: EXIT.invalid })
    throw e
  }
}

/** --since / --from / --to as a range; a bad one is exit 4. */
export const rangeOf = (o: { since?: string; from?: string; to?: string }) => toInvalid(() => parseTimeRange(o))

export function signalOf(s: string | undefined): ExplorerSignal {
  if (s === undefined || s === 'logs' || s === 'spans') return (s ?? 'logs') as ExplorerSignal
  throw new CliError(`--signal ${s}: logs or spans`, { exitCode: EXIT.invalid })
}

/** The Explorer's state for CLI arguments: filters, free words as the search, the time range, agg and group-by. */
export function stateFrom(ctx: Ctx, signal: ExplorerSignal, args: string[], o: QueryOpts, agg?: string): ExplorerState {
  return toInvalid(() => {
    const words = args.filter((a) => !isFilterArg(a))
    const search = o.search ?? words.join(' ')
    return {
      project: ctx.cfg.project,
      signal,
      range: parseTimeRange(o),
      filters: parseFilters(signal, args.filter(isFilterArg)),
      search,
      ...(agg && { agg: parseAgg(signal, agg) }),
      groupBy: parseFieldList(signal, o.by),
    }
  })
}

export function limitOf(o: QueryOpts, def: number): number {
  if (o.limit === undefined) return def
  const n = Number(o.limit)
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new CliError('--limit: 1 to 1000', { exitCode: EXIT.invalid })
  return n
}

/** Checks the AST here first, so a mistake is explained before any request. */
export function checked(q: QueryInput): QueryInput {
  const p = querySchema.safeParse(q)
  if (!p.success) throw new CliError(`Invalid query: ${p.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ')}`, { exitCode: EXIT.invalid })
  return q
}

const explorerUrl = (ctx: Ctx, st: ExplorerState, page = EXPLORER_PATH, def: ExplorerSignal = 'logs') => `${ctx.cfg.url}${page}?${stateToSearch({ ...st, project: ctx.project() }, def)}`

export const metaNote = (ctx: Ctx, n: number, m: QueryMeta | undefined) => {
  if (!ctx.json && m) ctx.note(`${n} row${n === 1 ? '' : 's'} · ${formatDuration(m.ms * 1e6)} · ${formatBytes(m.bytesScanned)} scanned`)
}

/** A row's value for a field: columns as they are, attr./res. keys from the json columns. */
export function fieldValue(signal: Signal, row: Row, field: string): unknown {
  const f = canonicalField(signal, field)
  const m = /^(attr|res)\.(.+)$/.exec(f)
  if (m) return (row[m[1] === 'attr' ? 'attributes' : 'resource'] as Row | undefined)?.[m[2]]
  return row[f]
}

/** A table column for a field id: times, durations, severity and status styled; attr./res. keys read from json. */
const fieldColumn = (signal: ExplorerSignal, f: string, header = f.toUpperCase()): Column<Row> => ({
  header,
  value: (r) => (f === 'ts' ? when(r.ts) : f === 'duration_ns' ? dur(r.duration_ns) : fieldValue(signal, r, f)),
  style: f === 'severity' ? (s, r) => severityStyle(r.severity)(s) : f === 'status' ? (s, r) => statusStyle(r.status)(s) : undefined,
  right: f === 'duration_ns' || undefined,
  max: f === 'service' ? 30 : undefined,
})

/**
 * The app's default columns (shared/columns.ts) minus the attribute summary, the empty ones hidden as there, plus the
 * trace id for spans (what `houston trace` takes). The free text (body, name) goes last: the table cuts the last
 * column to the terminal.
 */
export function defaultFields(signal: ExplorerSignal, rows: Row[]): string[] {
  const ids = [...DEFAULT_COLUMNS[signal].filter((c) => c !== ATTRS), ...(signal === 'spans' ? ['trace_id'] : [])]
  const text = SEARCH_COLUMN[signal]
  return visibleColumns([...ids.filter((c) => c !== text), text], rows)
}

/** Rows as a table: the signal's default columns, or `--fields`. */
export function rowsTable(signal: ExplorerSignal, rows: Row[], fieldList: string[]): string {
  const cols = fieldList.length ? fieldList.map((f) => fieldColumn(signal, f)) : defaultFields(signal, rows).map((f) => fieldColumn(signal, f, columnLabel(signal, f).toUpperCase()))
  return table(rows, cols, '(no rows in this window)')
}

/** `--fields` trims JSON rows too, so an agent reads only what it asked for. */
export const pick = (signal: Signal, rows: Row[], fieldList: string[]) => (fieldList.length ? rows.map((r) => Object.fromEntries(fieldList.map((f) => [f, fieldValue(signal, r, f) ?? null]))) : rows)

export const aggValue = (fn: string, field: string | undefined, v: unknown) => {
  if (v === null || v === undefined) return '-'
  const n = Number(v)
  if (fn === 'error_ratio') return formatPercent(n)
  if (field === 'duration_ns' && fn !== 'count' && fn !== 'count_distinct') return formatDuration(n)
  return formatCount(n)
}

export function aggTable(q: QueryInput, rows: Row[]): string {
  const groups = q.groupBy ?? []
  const fn = q.agg?.fn ?? 'count'
  return table(rows, [
    ...groups.map((g) => ({ header: g.toUpperCase(), value: (r: Row) => r[canonicalField(q.signal, g)] ?? r[g], max: 60 })),
    { header: `${fn.toUpperCase()}${q.agg?.field ? `(${q.agg.field})` : ''}`, value: (r: Row) => aggValue(fn, q.agg?.field, r.value), right: groups.length > 0 },
  ], '(nothing in this window)')
}

/** Runs a query (rows or aggregate) and prints it. */
export async function runQuery(ctx: Ctx, q: QueryInput, fieldList: string[] = []) {
  const r = await ctx.api().request<RowsResponse>('POST', '/api/query', { query: { project: ctx.project() }, body: checked(q) })
  const rows = q.agg ? r.rows : pick(q.signal, r.rows, fieldList)
  ctx.print({ ...r, rows }, () => (q.agg ? aggTable(q, r.rows) : rowsTable(q.signal as ExplorerSignal, r.rows, fieldList)))
  metaNote(ctx, r.rows.length, r.meta)
}

async function events(ctx: Ctx, signal: ExplorerSignal, args: string[], o: QueryOpts) {
  const st = stateFrom(ctx, signal, args, o)
  // root spans are the Traces page's list; everything else opens in the Explorer
  if (o.url) return void process.stdout.write((o.roots ? explorerUrl(ctx, st, '/traces', 'spans') : explorerUrl(ctx, st)) + '\n')
  const fieldList = toInvalid(() => parseFieldList(signal, o.fields))
  await runQuery(ctx, rowsQuery(st, { limit: limitOf(o, 100), roots: signal === 'spans' && !!o.roots }), fieldList)
}

/** Events are sparse, so they get a wider default window than a search. */
const EVENTS_SINCE = '24h'

/** `events`: the names seen, or with one, its occurrences. */
async function eventNames(ctx: Ctx, name: string | undefined, args: string[], opts: QueryOpts) {
  const o = opts.since || opts.from || opts.to ? opts : { ...opts, since: EVENTS_SINCE }
  if (name !== undefined) {
    if (isFilterArg(name)) throw new CliError(`${name}: name the event first, then filters (or use \`houston logs 'event_name?' ${name}\`)`, { exitCode: EXIT.invalid })
    return events(ctx, 'logs', [`event_name=${JSON.stringify(name)}`, ...args], o)
  }
  const range = toInvalid(() => parseTimeRange(o))
  const project = ctx.project()
  const window: Record<string, string> = 'last' in range ? { last: range.last } : { from: String(range.from), to: String(range.to) }
  if (o.url) return void process.stdout.write(`${ctx.cfg.url}/events?${new URLSearchParams({ project, ...window })}\n`)
  const r = await ctx.api().request<EventsResponse>('GET', '/api/events', { query: { project, ...window } })
  ctx.print(r, () =>
    table(r.events, [
      { header: 'EVENT', value: (e) => e.name },
      { header: 'COUNT', value: (e) => formatCount(e.count), right: true },
      { header: 'ERRORS', value: (e) => formatCount(e.errors), right: true, style: (t, e) => (e.errors ? chalk.red(t) : t) },
      { header: 'SERVICES', value: (e) => formatCount(e.services), right: true },
      { header: 'LAST SEEN', value: (e) => when(e.lastSeen) },
    ], '(no events in this window)'),
  )
  metaNote(ctx, r.events.length, r.meta)
}

async function aggregate(ctx: Ctx, aggSpec: string, args: string[], o: QueryOpts) {
  const signal = signalOf(o.signal)
  const st = stateFrom(ctx, signal, args, o, aggSpec)
  if (o.url) return void process.stdout.write(explorerUrl(ctx, st) + '\n')
  await runQuery(ctx, aggQuery(st, limitOf(o, 100)))
}


async function histogram(ctx: Ctx, args: string[], o: QueryOpts & { agg?: string; total?: boolean }) {
  const signal = signalOf(o.signal)
  const st = stateFrom(ctx, signal, args, o, o.agg)
  if (o.url) return void process.stdout.write(explorerUrl(ctx, st) + '\n')
  let q = histogramQuery(st)
  if (o.total) q = { ...q, groupBy: undefined }
  else if (st.groupBy.length && !st.agg) q = { ...q, groupBy: [st.groupBy[0]] }
  const r = await ctx.api().request<HistogramResponse>('POST', '/api/query/histogram', { query: { project: ctx.project() }, body: checked(q) })
  ctx.print(r, () => histogramText(q, r))
  metaNote(ctx, r.buckets.length, r.meta)
}

function histogramText(q: QueryInput, r: HistogramResponse): string {
  const g = q.groupBy?.[0]
  const fn = q.agg?.fn ?? 'count'
  const additive = fn === 'count' || fn === 'sum'
  const byBucket = new Map<string, Map<string, number>>()
  const series = new Map<string, number>()
  for (const b of r.buckets) {
    const key = String(b.bucket)
    const s = !g ? 'value' : b.other ? '(other)' : String(b[canonicalField(q.signal, g)] ?? '(none)')
    const v = Number(b.value)
    ;(byBucket.get(key) ?? byBucket.set(key, new Map()).get(key)!).set(s, v)
    series.set(s, (series.get(s) ?? 0) + (Number.isFinite(v) ? v : 0))
  }
  const names = [...series.keys()].sort((a, b) => series.get(b)! - series.get(a)!)
  const rows = [...byBucket.entries()].map(([bucket, m]) => ({ bucket, m, total: additive ? [...m.values()].reduce((a, b) => a + b, 0) : Math.max(...m.values()) }))
  const max = Math.max(1, ...rows.map((x) => x.total))
  const bar = (n: number) => '█'.repeat(Math.round((n / max) * 30))
  const sev = (name: string) => (g === 'severity' ? severityStyle(name) : g === 'status' ? statusStyle(name) : (s: string) => s)
  return [
    chalk.dim(`${fn}${q.agg?.field ? ` of ${q.agg.field}` : ''} per ${formatDuration(r.bucketSeconds * 1e9)}${g ? ` by ${g}` : ''}`),
    table(rows, [
      { header: 'BUCKET', value: (x) => when(x.bucket) },
      ...(g ? names.slice(0, 9).map((n) => ({ header: n.toUpperCase(), value: (x: (typeof rows)[number]) => aggValue(fn, q.agg?.field, x.m.get(n) ?? 0), right: true, style: (s: string) => sev(n)(s) })) : []),
      ...(additive && g ? [{ header: 'TOTAL', value: (x: (typeof rows)[number]) => formatCount(x.total), right: true }] : []),
      ...(!g ? [{ header: fn.toUpperCase(), value: (x: (typeof rows)[number]) => aggValue(fn, q.agg?.field, x.total), right: true }] : []),
      { header: '', value: (x) => bar(x.total) },
    ], '(nothing in this window)'),
  ].join('\n')
}

type Trace = Omit<TraceResponse, 'spans'> & { spans: (Row & { span_id: string; parent_span_id?: string | null; ts: unknown })[] }

function waterfallText(t: Trace): string {
  const w = layoutWaterfall(t.spans)
  const W = 40
  const cols = process.stdout.isTTY ? process.stdout.columns || 140 : 140
  const nameW = Math.max(24, Math.min(70, cols - W - 40))
  const head = `${chalk.bold(t.traceId)}  ${t.spans.length} spans · ${formatDuration(w.total * 1e6)} · ${w.services.join(', ')}${w.errors ? ` · ${chalk.red(`${w.errors} error${w.errors === 1 ? '' : 's'}`)}` : ''}`
  const lines = w.rows.map((r) => {
    const s = r.span
    const err = isError('spans', s)
    const name = cell(`${'  '.repeat(r.depth)}${r.orphan ? '… ' : ''}${s.name ?? s.span_id}`)
    const nm = (name.length > nameW ? name.slice(0, nameW - 1) + '…' : name).padEnd(nameW)
    const start = w.total ? Math.round((r.offset / w.total) * W) : 0
    const len = Math.max(1, w.total ? Math.round((r.duration / w.total) * W) : W)
    const barText = (' '.repeat(Math.min(start, W - 1)) + '▇'.repeat(Math.min(len, W - Math.min(start, W - 1)))).padEnd(W)
    const svc = cell(s.service).slice(0, 18).padEnd(18)
    // one character per span type (D db, A gen AI, H http in, → http out, Q queue, C cron, R rpc, · internal)
    const mark = CATEGORY_INFO[spanCategory(s)].mark
    return `${chalk.dim(mark)} ${err ? chalk.red(nm) : nm}  ${svc}  ${formatDuration(Number(s.duration_ns)).padStart(9)}  ${err ? chalk.red(barText) : barText}  ${chalk.dim(String(s.span_id))}`
  })
  return [head, chalk.dim(`T ${'SPAN'.padEnd(nameW)}  ${'SERVICE'.padEnd(18)}  ${'DURATION'.padStart(9)}  ${'TIMELINE'.padEnd(W)}  SPAN ID`), ...lines].join('\n')
}

type Saved = { id: string; name: string; query: QueryInput; createdAt: number; updatedAt: number }

type Asked = { query: QueryInput; explanation?: string; meta: { model: string; ms: number } }

export function registerSearch(program: Command) {
  const fieldsOpt = (c: Command) => c.option('--fields <list>', 'columns to show (and keep in --json rows): ts,service,attr.user.id,…')

  fieldsOpt(queryOptions(program.command('logs [filters...]').description('search log records: filters like severity=ERROR service=api body~timeout'), { signal: false })).action(
    act((ctx, args: string[], o: QueryOpts) => events(ctx, 'logs', args, o)),
  )
  fieldsOpt(queryOptions(program.command('spans [filters...]').description('search spans: filters like http_status>=500 duration_ns>500ms'), { signal: false }))
    .option('--roots', 'root spans only (one row per trace)')
    .action(act((ctx, args: string[], o: QueryOpts) => events(ctx, 'spans', args, o)))

  fieldsOpt(queryOptions(program.command('events [name] [filters...]').description('event names seen (default the last 24h), or one event’s occurrences'), { signal: false })).action(
    act((ctx, name: string | undefined, args: string[], o: QueryOpts) => eventNames(ctx, name, args, o)),
  )

  queryOptions(program.command('count [filters...]').description('count matching rows, optionally --by up to 3 fields'))
    .option('--by <fields>', 'group by, comma-separated (≤ 3)')
    .action(act((ctx, args: string[], o: QueryOpts) => aggregate(ctx, 'count', args, o)))
  queryOptions(program.command('agg <fn[:field]> [filters...]').description('aggregate: count, count_distinct:f, avg|min|max|sum:f, p50|p90|p95|p99:f, error_ratio'))
    .option('--by <fields>', 'group by, comma-separated (≤ 3)')
    .action(act((ctx, fn: string, args: string[], o: QueryOpts) => aggregate(ctx, fn, args, o)))

  queryOptions(program.command('histogram [filters...]').description('counts over time, stacked by severity (logs) or status (spans)'), { limit: false })
    .option('--by <field>', 'stack by this field instead')
    .option('--agg <fn[:field]>', 'chart an aggregate instead of the count')
    .option('--total', 'one series, not stacked')
    .action(act((ctx, args: string[], o: QueryOpts & { agg?: string; total?: boolean }) => histogram(ctx, args, o)))

  program
    .command('facets <field>')
    .description('top 20 values of a field (cached 5 min on the server)')
    .option('--signal <signal>', 'logs, spans or metrics', 'logs')
    .option('--window <w>', '1h, 24h or 7d (up to 7d)', '1h')
    .action(
      act(async (ctx, field: string, o: { signal: string; window: string }) => {
        const r = await ctx.api().request<FacetsResponse>('GET', `/api/facets/${enc(field)}`, { query: { project: ctx.project(), signal: o.signal, window: o.window } })
        ctx.print(r, () => table(r.values, [{ header: 'COUNT', value: (v) => formatCount(v.count), right: true }, { header: field.toUpperCase(), value: (v) => v.value }], '(no values in this window)'))
      }),
    )

  program
    .command('services')
    .description('every service with span rate, errors, p50/p95 and log counts')
    .option('--window <w>', 'look back (≤ 7d)', '1h')
    .action(
      act(async (ctx, o: { window: string }) => {
        const r = await ctx.api().request<ServicesResponse>('GET', '/api/services', { query: { project: ctx.project(), window: o.window } })
        ctx.print(r, () =>
          table(r.services, [
            { header: 'SERVICE', value: (s) => s.service },
            { header: 'SPANS', value: (s) => formatCount(s.spans), right: true },
            { header: 'ERR%', value: (s) => (s.spans ? formatPercent(s.spanErrors / s.spans) : '-'), right: true, style: (t, s) => (s.spanErrors ? chalk.red(t) : t) },
            { header: 'P50', value: (s) => dur(s.p50Ns), right: true },
            { header: 'P95', value: (s) => dur(s.p95Ns), right: true },
            { header: 'LOGS', value: (s) => formatCount(s.logs), right: true },
            { header: 'LOG ERRORS', value: (s) => formatCount(s.logErrors), right: true, style: (t, s) => (s.logErrors ? chalk.red(t) : t) },
          ], '(no services in this window)'),
        )
        metaNote(ctx, r.services.length, r.meta)
      }),
    )

  program
    .command('trace <traceId>')
    .description('one trace as a text waterfall (searches ±1 h around --ts, default now; with --dur, just the root span’s minutes)')
    .option('--ts <time>', 'a time hint: a span’s or log’s ts (ISO or epoch ms)')
    .option('--dur <ms>', 'the root span’s duration in ms, --ts being the root’s ts: searches 2 min before it to 5 min past its end')
    .option('--url', 'print the trace page link instead')
    .action(
      act(async (ctx, id: string, o: { ts?: string; dur?: string; url?: boolean }) => {
        if (o.dur !== undefined && (!o.ts || !/^\d+(\.\d+)?$/.test(o.dur))) throw new CliError('--dur takes a duration in ms, with --ts (the root span’s ts).', { exitCode: EXIT.invalid })
        if (o.url) return void process.stdout.write(`${ctx.cfg.url}/traces/${id.toLowerCase()}?project=${enc(ctx.project())}${o.ts ? `&ts=${Number.isFinite(Number(o.ts)) ? o.ts : Date.parse(o.ts)}` : ''}${o.dur ? `&dur=${Math.ceil(Number(o.dur))}` : ''}\n`)
        const t = await ctx
          .api()
          .request<Trace>('GET', `/api/traces/${enc(id)}`, { query: { project: ctx.project(), ts: o.ts, dur: o.dur } })
          .catch((e) => {
            if (e instanceof ApiError && e.code === 'not_found')
              throw new CliError(`No spans of trace ${id} ${o.dur ? 'around that root span' : `within an hour of ${o.ts ? 'that time' : 'now'}`}.`, { exitCode: EXIT.notFound, hint: 'Pass --ts with the time of a log or span from the trace; spans take a minute or two to be searchable.', body: e.body })
            throw e
          })
        ctx.print(t, () => waterfallText(t))
        if (!ctx.json) {
          const start = Math.min(...t.spans.map((s) => Date.parse(String(s.ts))))
          const end = Math.max(...t.spans.map((s) => Date.parse(String(s.ts)) + Number(s.duration_ns ?? 0) / 1e6))
          ctx.note(`its logs: houston logs trace_id=${t.traceId} --from ${new Date(start - 60_000).toISOString()} --to ${new Date(Math.ceil(end) + 60_000).toISOString()}`)
        }
      }),
    )

  program
    .command('trace-errors <traceIds...>')
    .description('which of these traces have an ERROR span (≤ 200 ids; searched to 5 min past --to)')
    .option('--since <duration>', 'the window their root spans are in (default 1h)')
    .option('--from <time>', 'start')
    .option('--to <time>', 'end')
    .action(
      act(async (ctx, ids: string[], o: QueryOpts) => {
        const range = resolveRange(toInvalid(() => parseTimeRange(o.since || o.from || o.to ? o : { since: '1h' })), Date.now())
        const r = await ctx.api().request<TraceErrorsResponse>('POST', '/api/traces/errors', { query: { project: ctx.project() }, body: { traceIds: ids.map((x) => x.toLowerCase()), ...range } })
        ctx.print(r, () => (r.traceIds.length ? r.traceIds.map((x) => chalk.red(x)).join('\n') : chalk.dim('(none of them has an ERROR span)')))
      }),
    )

  const saved = program.command('saved').description('saved queries (per project, shared by the team)')
  saved.command('list').description('list saved queries').action(
    act(async (ctx) => {
      const r = await ctx.api().request<{ queries: Saved[] }>('GET', '/api/saved-queries', { query: { project: ctx.project() } })
      ctx.print(r, () => table(r.queries, [
        { header: 'ID', value: (s) => s.id },
        { header: 'NAME', value: (s) => s.name, max: 40 },
        { header: 'UPDATED', value: (s) => day(s.updatedAt) },
        { header: 'COMMAND', value: (s) => cliCommand(s.query) },
      ], 'No saved queries.'))
    }),
  )
  const savedQuery = (ctx: Ctx, signal: string, args: string[], o: QueryOpts & { agg?: string }) => {
    const st = stateFrom(ctx, signalOf(signal), args, o, o.agg)
    return checked(st.agg ? aggQuery(st, limitOf(o, 100)) : rowsQuery(st, { limit: limitOf(o, 100) }))
  }
  queryOptions(saved.command('save <name> <signal> [filters...]').description('save a query: houston saved save "5xx" spans \'http_status>=500\' --since 1h'), { signal: false })
    .option('--agg <fn[:field]>', 'an aggregate')
    .option('--by <fields>', 'group by (with --agg)')
    .action(
      act(async (ctx, name: string, signal: string, args: string[], o: QueryOpts & { agg?: string }) => {
        const r = await ctx.api().request<{ query: Saved }>('POST', '/api/saved-queries', { query: { project: ctx.project() }, body: { name, query: savedQuery(ctx, signal, args, o) } })
        ctx.print(r, () => `Saved "${r.query.name}" (${r.query.id}).`)
      }),
    )
  queryOptions(saved.command('update <id> [filters...]').description('rename (--name) or replace the query (--signal and filters)'), { limit: true, signal: false })
    .option('--name <name>', 'new name')
    .option('--signal <signal>', 'replace the query: logs or spans')
    .option('--agg <fn[:field]>', 'an aggregate')
    .option('--by <fields>', 'group by (with --agg)')
    .action(
      act(async (ctx, id: string, args: string[], o: QueryOpts & { agg?: string; name?: string }) => {
        if (!o.name && !o.signal) throw new CliError('Give --name, or --signal with the new query.', { exitCode: EXIT.invalid })
        const body = { ...(o.name && { name: o.name }), ...(o.signal && { query: savedQuery(ctx, o.signal, args, o) }) }
        const r = await ctx.api().request<{ query: Saved }>('PATCH', `/api/saved-queries/${enc(id)}`, { query: { project: ctx.project() }, body })
        ctx.print(r, () => `Saved "${r.query.name}".`)
      }),
    )
  saved
    .command('run <idOrName>')
    .description('run a saved query (its relative range counts back from now)')
    .option('--limit <n>', 'rows (max 1000)')
    .option('--fields <list>', 'columns to show')
    .action(
      act(async (ctx, ref: string, o: QueryOpts) => {
        const { queries } = await ctx.api().request<{ queries: Saved[] }>('GET', '/api/saved-queries', { query: { project: ctx.project() } })
        const s = queries.find((x) => x.id === ref) ?? queries.find((x) => x.name.toLowerCase() === ref.toLowerCase())
        if (!s) throw new CliError(`No saved query ${ref}.`, { exitCode: EXIT.notFound, hint: 'See `houston saved list`.' })
        await runQuery(ctx, { ...s.query, ...(o.limit && { limit: limitOf(o, 100) }) }, toInvalid(() => parseFieldList(s.query.signal, o.fields)))
      }),
    )
  saved
    .command('delete <id>')
    .description('delete a saved query')
    .action(act(async (ctx, id: string) => ctx.print(await ctx.api().request('DELETE', `/api/saved-queries/${enc(id)}`, { query: { project: ctx.project() } }), () => `Deleted ${id}.`)))

  program
    .command('ask <question>')
    .description('turn a question into a query (printed as a houston command); --run runs it')
    .option('--signal <signal>', 'logs or spans (default: the model picks)')
    .option('--since <duration>', 'the range to ask about')
    .option('--from <time>', 'start')
    .option('--to <time>', 'end')
    .option('--run', 'run the proposed query')
    .option('--limit <n>', 'rows when run')
    .action(
      act(async (ctx, question: string, o: QueryOpts & { run?: boolean }) => {
        const timeRange = o.since || o.from || o.to ? toInvalid(() => parseTimeRange(o)) : undefined
        const body = { question, ...(o.signal && { signal: signalOf(o.signal) }), ...(timeRange && { timeRange }), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
        const a = await ctx.api().request<Asked>('POST', '/api/query/ask', { query: { project: ctx.project() }, body })
        const command = cliCommand(a.query)
        const q = { ...a.query, ...(o.limit && { limit: limitOf(o, 100) }) }
        if (ctx.json && !o.run) return ctx.print({ ...a, command }, () => '')
        if (ctx.json) {
          const r = await ctx.api().request<RowsResponse>('POST', '/api/query', { query: { project: ctx.project() }, body: q })
          return ctx.print({ ...a, command, result: r }, () => '')
        }
        if (a.explanation) process.stdout.write(inert(a.explanation) + '\n')
        process.stdout.write(chalk.bold(command) + '\n')
        if (!a.query.agg && a.query.filters?.length) ctx.note(`filters: ${(a.query.filters ?? []).map(formatFilter).join(' ')}`)
        if (o.run) {
          process.stdout.write('\n')
          await runQuery(ctx, q)
        } else ctx.note('Run it with --run, or edit the command above.')
      }),
    )
}
