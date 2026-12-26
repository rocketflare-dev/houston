// Basin's rows for the projects' database statements (query/insights.ts) as `GET /api/db/queries` answers them. Spans
// stored before ingest hashed their SQL come grouped by raw text: those get the hash ingest would have given them, and
// join the newer spans of the same statement. Their text stops here, no list carries SQL.
import { DB_SORTS, dbCandidates, sortStatements, statementKey, type DbBucket, type DbCaller, type DbCandidate, type DbIdKind, type DbProject, type DbStatement, type DbTotals, type TraceRef } from '../../shared/db-insights'
import type { DbQueriesResponse, Row } from '../../shared/query/responses'
import { QUERY_HASH_RE } from '../../shared/sql-keys'
import type { ProjectName, ProjectRef } from '../../shared/types'
import { summarizeSql } from '../../otel/src/sql-text'
import { sha256Hex } from './auth-utils'
import { msTimestamp } from './basin'
import { pickRows } from './pick-rows'
import { MAX_GROUPS, REPEATS } from './query/insights'
import { hashStatement } from './sql-texts'

/** Statements in a response: those with the most time, over several projects by `pickRows`. */
export const MAX_STATEMENTS = 200
/** Paths per statement. */
export const MAX_CALLERS = 10
/** A summary is a few words; a sender may have put its SQL there. */
const MAX_SUMMARY = 100
/** A longer span name is no use as a filter. */
const MAX_SPAN_NAME = 300

export const num = (v: unknown) => (Number.isFinite(Number(v ?? 0)) ? Number(v ?? 0) : 0)
export const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)
const clip = (s: string, n = MAX_SUMMARY) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

const REF_RE = /^([0-9a-f]{32}) (?:([0-9a-f]{16}) )?(\S+)$/
/** `<trace id> [<span id> ]<ts>`; null for anything else (a span without a trace). */
export function traceRef(v: unknown): TraceRef | null {
  const m = REF_RE.exec(String(v ?? ''))
  return m && Number.isFinite(Date.parse(m[3])) ? { traceId: m[1], spanId: m[2] ?? null, ts: String(msTimestamp(m[3])) } : null
}

type Id = { id: string; idKind: DbIdKind }

/** The statement behind a group's key (query/insights.ts KEY). */
async function idOf(r: Row): Promise<Id> {
  const k = String(r.k)
  const v = k.slice(2)
  if (k.startsWith('h:') && QUERY_HASH_RE.test(v)) return { id: v, idKind: 'hash' }
  if (k.startsWith('t:') && text(r.text)) {
    const h = await hashStatement(r.text as string, r.system)
    if (h) return { id: h.hash, idKind: 'text' }
  }
  // a name can hold anything, and an id ends up in a command line
  return { id: `name-${(await sha256Hex(k)).slice(0, 16)}`, idKind: 'name' }
}

/** What to call it: its summary, else what its SQL says, else the span name. */
function describe(r: Row): Pick<DbStatement, 'summary' | 'operation' | 'table'> {
  const named = /^(select|insert|update|delete|merge) (\S+)$/i.exec(String(r.name ?? ''))
  const sql = text(r.text) ? summarizeSql(r.text as string) : null
  const operation = text(r.operation) ?? (sql?.kind === 'statement' ? sql.operation : undefined) ?? named?.[1] ?? null
  const table = text(r.tbl) ?? (sql?.kind === 'statement' ? sql.collection : undefined) ?? named?.[2] ?? null
  const fromSql = sql && operation ? [operation, table].filter(Boolean).join(' ') : null
  return { summary: clip(text(r.summary) ?? fromSql ?? text(r.name) ?? 'unknown'), operation: operation && clip(operation.toUpperCase()), table: table && clip(table) }
}

type Merged = DbStatement & { groups: number; rowsCalls: number; rowsSum: number }

function toStatement(r: Row, id: Id, project: ProjectName): Merged {
  const rowsCalls = num(r.rows_calls)
  const slow = { calls: num(r.slow_calls), first: num(r.slow_first), alone: num(r.slow_alone), overNs: num(r.slow_over_ns), firstOverNs: num(r.slow_first_over_ns) }
  const errors = num(r.errors)
  return {
    project,
    ...id,
    approximate: false,
    ...describe(r),
    spanName: String(r.name ?? '').length <= MAX_SPAN_NAME ? text(r.name) : null,
    system: text(r.system),
    services: (Array.isArray(r.services) ? r.services : []).filter((s): s is string => typeof s === 'string' && s !== '').sort(),
    calls: num(r.calls),
    totalNs: num(r.total_ns),
    p50Ns: num(r.p50_ns),
    p95Ns: num(r.p95_ns),
    maxNs: num(r.max_ns),
    errors,
    errorNs: num(r.error_ns),
    rows: rowsCalls ? { avg: num(r.rows_sum) / rowsCalls, max: num(r.rows_max) } : null,
    perTrace: { traces: 0, calls: 0, p95: 0, max: 0 },
    slow,
    callers: [],
    moreCallers: 0,
    // the picks fall back to any span when nothing qualifies, so each needs its count
    traces: { slowest: traceRef(r.slowest), repeats: null, error: errors ? traceRef(r.error_ref) : null, rows: rowsCalls ? traceRef(r.rows_ref) : null, slowFirst: slow.first ? traceRef(r.slow_first_ref) : null },
    groups: 1,
    rowsCalls,
    rowsSum: num(r.rows_sum),
  }
}

/** Adds group `b` to `a`: sums add up, percentiles take the higher. */
function merge(a: Merged, b: Merged) {
  const later = <T>(x: T | null, y: T | null, yWins: boolean) => (y !== null && (x === null || yWins) ? y : x)
  a.traces.slowest = later(a.traces.slowest, b.traces.slowest, b.maxNs > a.maxNs)
  a.traces.error = later(a.traces.error, b.traces.error, false)
  a.traces.rows = later(a.traces.rows, b.traces.rows, (b.rows?.max ?? 0) > (a.rows?.max ?? 0))
  a.traces.slowFirst = later(a.traces.slowFirst, b.traces.slowFirst, b.slow.firstOverNs > a.slow.firstOverNs)
  if (b.idKind === 'hash') a.idKind = 'hash'
  a.services = [...new Set([...a.services, ...b.services])].sort()
  for (const k of ['calls', 'totalNs', 'errors', 'errorNs', 'groups', 'rowsCalls', 'rowsSum'] as const) a[k] += b[k]
  for (const k of ['p50Ns', 'p95Ns', 'maxNs'] as const) a[k] = Math.max(a[k], b[k])
  for (const k of ['calls', 'first', 'alone', 'overNs', 'firstOverNs'] as const) a.slow[k] += b.slow[k]
  a.rows = a.rowsCalls ? { avg: a.rowsSum / a.rowsCalls, max: Math.max(a.rows?.max ?? 0, b.rows?.max ?? 0) } : null
  a.approximate = true
}

/** `repeats` null: the statements carry them (`REPEATS`). */
export type DbRows = { statements: Row[]; repeats: Row[] | null; callers: Row[]; totals: Row[]; series: Row[] }

/** Whose a row is: it says so when the query was over several projects. */
export function ownerOf(projects: readonly ProjectRef[]): (r: Row) => ProjectName | undefined {
  const names = new Map(projects.map(({ id, slug, name }) => [id, { slug, name }]))
  return (r) => names.get(projects.length > 1 ? String(r.project_id) : projects[0]?.id)
}

/** The response, without its meta. `projects`: the ones the rows were asked for. */
export async function dbQueries(rows: DbRows, bucketSeconds: number, projects: readonly ProjectRef[]): Promise<Omit<DbQueriesResponse, 'meta'>> {
  const many = projects.length > 1
  const owner = ownerOf(projects)
  const keyOf = (r: Row) => JSON.stringify([r.project_id, r.k])
  const byId = new Map<string, Merged>()
  const byKey = new Map<string, Merged>()
  for (const r of rows.statements) {
    const project = owner(r)
    if (!project) continue
    const next = toStatement(r, await idOf(r), project)
    const id = statementKey(next)
    const seen = byId.get(id)
    if (seen) merge(seen, next)
    else byId.set(id, next)
    byKey.set(keyOf(r), seen ?? next)
  }

  const repeats = rows.repeats ?? rows.statements.map((r): Row => ({ project_id: r.project_id, k: r.k, ...Object.fromEntries(Object.entries(REPEATS).map(([k, column]) => [k, r[column]])) }))
  for (const r of repeats) {
    const s = byKey.get(keyOf(r))
    if (!s) continue
    const p = s.perTrace
    if (num(r.max) > p.max) s.traces.repeats = traceRef(r.worst)
    s.perTrace = { traces: p.traces + num(r.traces), calls: p.calls + num(r.calls), p95: Math.max(p.p95, num(r.p95)), max: Math.max(p.max, num(r.max)) }
  }

  const callers = new Map<Merged, Map<string | null, DbCaller>>()
  for (const r of rows.callers) {
    const s = byKey.get(keyOf(r))
    if (!s) continue
    const of = callers.get(s) ?? callers.set(s, new Map()).get(s)!
    const path = text(r.path) && clip(r.path as string, 200)
    const c = of.get(path) ?? of.set(path, { path, calls: 0, totalNs: 0 }).get(path)!
    c.calls += num(r.calls)
    c.totalNs += num(r.total_ns)
  }
  for (const [s, of] of callers) {
    s.callers = [...of.values()].sort((a, b) => b.totalNs - a.totalNs).slice(0, MAX_CALLERS)
    s.moreCallers = of.size - s.callers.length
  }

  const all = [...byId.values()].sort((a, b) => b.totalNs - a.totalNs)
  const found = (slug: string) => all.filter((s) => s.project.slug === slug)
  /** Basin left some of the project's groups out. */
  const cutBy = (id: string) => {
    if (!many) return rows.statements.length >= MAX_GROUPS
    const own = rows.statements.filter((r) => r.project_id === id)
    return !own.length || own.length < num(own[0].groups)
  }
  const own = projects.flatMap(({ id, slug, name }): (DbProject & { cut: boolean })[] => {
    const t = rows.totals.find((r) => !many || r.project_id === id)
    const n = found(slug).length
    if (!n && !num(t?.calls)) return []
    const cut = cutBy(id)
    return [{ project: { slug, name }, cut, totals: totalsOf(t ?? {}, cut ? Math.max(n, num(t?.statements)) : n) }]
  })
  // over several projects the candidates come first, from every statement there is: the list then has each one's numbers
  const ranked = dbCandidates(all, own)
  const listed = all.length <= MAX_STATEMENTS ? all : many ? pickStatements(all, ranked) : all.slice(0, MAX_STATEMENTS)
  const keys = new Set(listed.map(statementKey))
  for (const p of own) p.totals.truncated = p.cut || found(p.project.slug).some((s) => !keys.has(statementKey(s)))
  const queries = listed.map(({ groups: _g, rowsCalls: _c, rowsSum: _s, ...s }): DbStatement => s)
  const totals: DbTotals = {
    ...totalsOf(rows.totals.find((r) => !many || r.project_id == null) ?? {}, own.reduce((n, p) => n + p.totals.statements, 0)),
    truncated: own.some((p) => p.totals.truncated),
  }
  const buckets = rows.series.map((r): DbBucket => ({ bucket: String(msTimestamp(r.bucket)), calls: num(r.calls), totalNs: num(r.total_ns), errors: num(r.errors) }))
  return {
    totals,
    projects: own.map(({ project, totals }) => ({ project, totals })).sort((a, b) => b.totals.totalNs - a.totals.totalNs),
    queries,
    candidates: ranked.filter((c) => keys.has(statementKey(c))),
    series: { bucketSeconds, buckets },
  }
}

const totalsOf = (t: Row, statements: number): DbTotals => ({
  calls: num(t.calls),
  totalNs: num(t.total_ns),
  p95Ns: num(t.p95_ns),
  errors: num(t.errors),
  traces: num(t.traces),
  statements,
  unreadable: num(t.unreadable),
  truncated: false,
})

/** MAX_STATEMENTS of several projects' statements, by total time: the first by any sort of the list, and by time at stake. */
function pickStatements(all: Merged[], candidates: readonly DbCandidate[]): Merged[] {
  const byKey = new Map(all.map((s) => [statementKey(s), s]))
  const atStake = [...new Set(candidates.map((c) => byKey.get(statementKey(c))!))]
  const picked = pickRows([sortStatements(all, 'total'), atStake, ...DB_SORTS.filter((by) => by !== 'total' && by !== 'statement').map((by) => sortStatements(all, by))] as Merged[][], MAX_STATEMENTS)
  return all.filter((s) => picked.has(s))
}
