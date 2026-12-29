// The Database page's state in its URL, and what it shows from `GET /api/db/queries`. Pure: the page and the CLI's
// `--url` links share it. Also what the `db` commands' arguments ask for, and the list each picks from the answer.
//   /database?project=shop&last=24h&kind=slow,busy&sort=-p95&q=orders&chart=calls&statement=<id>
//   /database?project=*&statement=<id>&in=shop    every project, with one project's statement open
import { DB_ID_RE, DB_KINDS, DB_MAX_RANGE_MS, DB_SORTS, sortStatements, statementKey, type DbBucket, type DbKind, type DbSort, type DbStatement } from './db-insights.ts'
import { ALL_PROJECTS } from './project-scope.ts'
import { durationMs, type Filter, type TimeRange } from './query/ast.ts'
import { CliSyntaxError, oneOf, parseTimeRange } from './query/cli-filters.ts'
import { withWindow, type WindowArgs } from './query/cli-query.ts'
import { withRange } from './query/range.ts'
import type { DbQueriesResponse, HistogramResponse } from './query/responses.ts'
import { QUERY_HASH } from './sql-keys.ts'
import { drawerProject, matchesWords, MAX_TEXT, parseIn, parseSort, sortParam, withParams, type SortState } from './table-view.ts'

export const DATABASE_PATH = '/database'

export type DbView = SortState<DbSort> & {
  /** candidates of these kinds; empty is every kind */
  kinds: DbKind[]
  /** words of a statement's summary or table */
  q: string
  chart: 'time' | 'calls'
  /** the statement in the drawer */
  statement: string | null
  /** whose it is, on a page of every project (`openStatement`) */
  in: string | null
}

export const DEFAULT_DB_VIEW: DbView = { kinds: [], sort: 'total', reverse: false, q: '', chart: 'time', statement: null, in: null }

/** Anything that doesn't parse gets its default: a hand-edited link still opens. */
export function parseDbView(search: string): DbView {
  const p = new URLSearchParams(search)
  const given = (p.get('kind') ?? '').split(',')
  const id = p.get('statement')?.toLowerCase() ?? ''
  return {
    kinds: DB_KINDS.filter((k) => given.includes(k)),
    ...parseSort(p.get('sort'), DB_SORTS, DEFAULT_DB_VIEW.sort),
    q: (p.get('q') ?? '').slice(0, MAX_TEXT),
    chart: p.get('chart') === 'calls' ? 'calls' : 'time',
    statement: DB_ID_RE.test(id) ? id : null,
    in: DB_ID_RE.test(id) ? parseIn(p) : null,
  }
}

/** `search` with this view in it, defaults left out and everything else (project, range) kept; without the `?`. */
export function withDbView(search: string, patch: Partial<DbView>): string {
  const v = { ...parseDbView(search), ...patch }
  // another statement, or none, isn't the last one's project's
  if (patch.statement !== undefined && patch.in === undefined) v.in = null
  return withParams(search, { kind: v.kinds.join(','), sort: sortParam(v, DEFAULT_DB_VIEW.sort), q: v.q, chart: v.chart === 'calls' ? v.chart : '', statement: v.statement ?? '', in: v.in ?? '' })
}

/** The key (`statementKey`) of the statement in the drawer of a page of `scope`; null for none, or another project's. */
export function openStatement(v: Pick<DbView, 'statement' | 'in'>, scope: string | null): { slug: string; id: string; key: string } | null {
  const slug = drawerProject(scope, v.in)
  return v.statement !== null && slug !== null ? { slug, id: v.statement, key: statementKey({ project: { slug }, id: v.statement }) } : null
}

/** The query string that narrows a page of every project to one: a statement of another project closes, the rest stays. */
export function narrowDb(search: string, slug: string): string {
  const open = openStatement(parseDbView(search), ALL_PROJECTS)
  return withDbView(withParams(search, { project: slug }), { statement: open?.slug === slug ? open.id : null })
}

export const databaseHref = (o: { project: string; range: TimeRange } & Partial<DbView>) => {
  const { project, range, ...view } = o
  return `${DATABASE_PATH}?${withDbView(withRange(new URLSearchParams({ project }).toString(), range), view)}`
}

/** Every word somewhere in the summary, the operation or the table. */
export const matchesText = (s: Pick<DbStatement, 'summary' | 'operation' | 'table'>, q: string) => matchesWords(`${s.summary} ${s.operation ?? ''} ${s.table ?? ''}`, q)

const TAG = 6
type Named = Pick<DbStatement, 'project' | 'id' | 'summary'>
/** By `statementKey`, for statements of one project that share their summary: the start of each one's id that tells them apart. */
export function statementTags(list: readonly Named[]): Map<string, string> {
  const by = new Map<string, Named[]>()
  for (const s of list) {
    const k = `${s.project.slug}/${s.summary}`
    by.set(k, [...(by.get(k) ?? []), s])
  }
  const out = new Map<string, string>()
  for (const same of by.values()) {
    if (same.length < 2) continue
    const bare = same.map((s) => s.id.replace(/^name-/, ''))
    let n = TAG
    while (n < 32 && new Set(bare.map((b) => b.slice(0, n))).size < bare.length) n++
    same.forEach((s, i) => out.set(statementKey(s), bare[i].slice(0, n)))
  }
  return out
}

/** The filter that finds a statement's spans in the Explorer: its hash, else its span name (which others may share). */
export function statementFilter(s: Pick<DbStatement, 'id' | 'idKind' | 'spanName'>): Filter | null {
  if (s.idKind === 'hash') return { field: `attr.${QUERY_HASH}`, op: 'eq', value: s.id }
  return s.spanName ? { field: 'name', op: 'eq', value: s.spanName } : null
}

/** The load per bucket as the chart takes it. */
export function dbHistogram(r: Pick<DbQueriesResponse, 'series' | 'meta'>, chart: DbView['chart']): HistogramResponse {
  const value = (b: DbBucket) => (chart === 'calls' ? b.calls : b.totalNs)
  return { buckets: r.series.buckets.map((b) => ({ bucket: b.bucket, value: value(b) })), bucketSeconds: r.series.bucketSeconds, topN: null, meta: r.meta }
}

// --- the commands ---

export const DB_DEFAULT_SINCE = '24h'
export const CANDIDATES_LIMIT = 20
export const STATEMENTS_LIMIT = 50
export const STATEMENTS_SORT: DbSort = 'total'

/** The window of a `db` command, and of `llm`: a day unless stated. */
export function dbWindow(o: WindowArgs, now = Date.now()): TimeRange {
  const r = parseTimeRange(withWindow(o, DB_DEFAULT_SINCE), now)
  if (('last' in r ? durationMs(r.last) : r.to - r.from) > DB_MAX_RANGE_MS) throw new CliSyntaxError('The window is at most 7 days.')
  return r
}

/** `slow,busy`; every kind when not stated. */
export const dbKinds = (v: string | undefined): readonly DbKind[] => (v === undefined ? DB_KINDS : v.split(',').map((k) => oneOf('--kind', k.trim(), DB_KINDS)))
export const dbSort = (v: string): DbSort => oneOf('--sort', v, DB_SORTS)

/** A statement id as the API gives them, from one typed in any case. */
export function dbId(v: string): string {
  const id = v.toLowerCase()
  if (!DB_ID_RE.test(id)) throw new CliSyntaxError(`${v}: not a statement id.`)
  return id
}

/** `db candidates`: the first `n` of these kinds; `of` is how many there are. */
export function candidatesAnswer(r: DbQueriesResponse, kinds: readonly DbKind[], n: number) {
  const found = r.candidates.filter((c) => kinds.includes(c.kind))
  return { answer: { totals: r.totals, projects: r.projects, candidates: found.slice(0, n), meta: r.meta }, of: found.length }
}

/** `db queries`: the first `n` by `sort`; `of` is how many there are. */
export const statementsAnswer = (r: DbQueriesResponse, sort: DbSort, n: number) => ({
  answer: { totals: r.totals, projects: r.projects, queries: sortStatements(r.queries, sort).slice(0, n), meta: r.meta },
  of: r.queries.length,
})
