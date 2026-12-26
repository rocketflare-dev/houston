// What `GET /api/db/queries` answers, and the rules that pick what to optimise from it. Pure: the Worker, the SPA and
// the CLI share it. houston sees a statement from its client only (time, rows, errors, where in the trace it ran), so
// a candidate is a likely one, and nothing here says what the database did (an index used or missing).
import { formatCount, formatDuration, formatPercent } from './format.ts'
import type { ProjectName } from './types.ts'

const MS = 1e6

// --- thresholds ---
/** A call this long is slow; a statement is when its p95 is. */
export const SLOW_NS = 500 * MS
/** Calls below which a percentile is only its slowest few. */
export const MIN_CALLS = 20
/** With fewer calls than that (a job run a few times a day), from here on the median says whether it's slow. */
export const MIN_CALLS_SLOW = 5
/** Calls of one statement in one trace, at p95 over its traces. */
export const REPEATS_P95 = 10
/** Share of the window's database time. */
export const BUSY_SHARE = 0.1
/** Rows returned per call, on average. */
export const MANY_ROWS = 500
export const FAILING_RATIO = 0.01
export const FAILING_MIN = 5
/** Slow calls that ran first in their trace, of all slow calls: from here on it's the position, not the SQL. */
export const FIRST_SHARE = 0.8
/** Slow calls that make a connection candidate on their own, when they are too few to move the p95. */
export const CONNECTION_MIN_SLOW = 5

/** The longest window `GET /api/db/queries` takes. */
export const DB_MAX_RANGE_MS = 7 * 86400_000

// --- the response ---
/** A span to look at: `ts` is the span's (or, for repeats, the first of them), a hint for the trace lookup. */
export type TraceRef = { traceId: string; spanId: string | null; ts: string }
/** `path` null: nothing says what the trace was for. */
export type DbCaller = { path: string | null; calls: number; totalNs: number }

/**
 * What a statement's id is. `hash`: its spans' `houston.db.query_hash`, which GET /api/db/statements/:hash takes.
 * `text`: the same hash, worked out from the text of spans stored before ingest did; the SQL is in those spans (the
 * `slowest` one), and maybe not stored. `name`: spans without a readable statement, grouped by span name.
 */
export type DbIdKind = 'hash' | 'text' | 'name'

/** One statement of one project: the same SQL in two projects is two, since each has a database of its own. */
export type DbStatement = {
  project: ProjectName
  /** Unique in its project (`statementKey` over several). */
  id: string
  idKind: DbIdKind
  /** Merged from groups Basin counted apart: percentiles are the highest group's, trace counts may count one twice. */
  approximate: boolean
  /** `SELECT orders`; never the SQL. */
  summary: string
  /** Its spans' name, to search them by; null when too long for a filter. */
  spanName: string | null
  operation: string | null
  table: string | null
  system: string | null
  services: string[]
  calls: number
  totalNs: number
  p50Ns: number
  p95Ns: number
  maxNs: number
  errors: number
  /** Time spent in the calls that failed. */
  errorNs: number
  /** Rows returned, over the calls that say; null when none does. */
  rows: { avg: number; max: number } | null
  /** Calls of this statement per trace that has it. */
  perTrace: { traces: number; calls: number; p95: number; max: number }
  /**
   * Calls of SLOW_NS or longer. `first`: the first database call of a trace with more of them; `alone`: the only one
   * of its trace, where being first says nothing. `overNs`: their time above SLOW_NS; `firstOverNs`: the `first` ones'.
   */
  slow: { calls: number; first: number; alone: number; overNs: number; firstOverNs: number }
  /** By time, the largest MAX_CALLERS; `moreCallers` counts the rest. */
  callers: DbCaller[]
  moreCallers: number
  traces: { slowest: TraceRef | null; repeats: TraceRef | null; error: TraceRef | null; rows: TraceRef | null; slowFirst: TraceRef | null }
}

/** Every database call in the window, listed or not. */
export type DbTotals = {
  calls: number
  totalNs: number
  p95Ns: number
  errors: number
  traces: number
  /** Distinct statements, an estimate when truncated. */
  statements: number
  /** Calls whose attributes are too large to read: grouped by span name, their rows unknown. */
  unreadable: number
  /** `queries` leaves some statements out (of one project: those with the least time). */
  truncated: boolean
}

/** A project's own totals, for each that has calls. */
export type DbProject = { project: ProjectName; totals: DbTotals }

export type DbBucket = { bucket: string; calls: number; totalNs: number; errors: number }

export const DB_KINDS = ['repeated', 'slow', 'connection', 'busy', 'rows', 'failing'] as const
export type DbKind = (typeof DB_KINDS)[number]
export const DB_KIND_LABEL: Record<DbKind, string> = {
  repeated: 'Repeated in one trace',
  slow: 'Slow',
  connection: 'Connection or wake-up',
  busy: 'Busy',
  rows: 'Many rows',
  failing: 'Failing',
}

export type DbCandidate = {
  project: ProjectName
  kind: DbKind
  id: string
  idKind: DbIdKind
  summary: string
  /** The numbers the rule read; `candidateEvidence` words them. */
  evidence: Record<string, number>
  next: string
  trace: TraceRef | null
  /**
   * The time a fix could touch, an upper estimate; what candidates are ordered by. Kinds overlap, so it doesn't add up.
   * repeated: the total less one average call per trace. slow: time above SLOW_NS. connection: the same, of the calls that ran
   * first. busy: the total. rows: the part of the total above MANY_ROWS, taking time to grow with rows. failing: time
   * in the calls that failed.
   */
  timeAtStakeNs: number
}

// --- the rules ---
type Found = Pick<DbCandidate, 'evidence' | 'next' | 'trace' | 'timeAtStakeNs'> | null

const enough = (s: DbStatement) => s.calls >= MIN_CALLS
const isSlow = (s: DbStatement) => (enough(s) ? s.p95Ns >= SLOW_NS : s.calls >= MIN_CALLS_SLOW && s.p50Ns >= SLOW_NS)
const isRepeated = (s: DbStatement) => enough(s) && s.perTrace.p95 >= REPEATS_P95
const mostlyFirst = (s: DbStatement) => s.slow.calls > 0 && s.slow.first / s.slow.calls >= FIRST_SHARE

const RULES: Record<DbKind, (s: DbStatement, projectNs: number) => Found> = {
  repeated(s) {
    const { traces, calls, p95, max } = s.perTrace
    if (!isRepeated(s)) return null
    return {
      evidence: { p95PerTrace: p95, maxPerTrace: max, traces, calls: s.calls },
      next:
        s.operation === 'INSERT' || s.operation === 'UPDATE' || s.operation === 'DELETE'
          ? 'Likely one write per item in a loop: send them as one statement (a multi-row insert, or a set-based update).'
          : 'Likely one query per item in a loop: fetch them together with a join or an IN list.',
      trace: s.traces.repeats,
      timeAtStakeNs: calls > 0 ? (s.totalNs * Math.max(0, calls - traces)) / calls : 0,
    }
  },
  slow(s) {
    if (!isSlow(s) || mostlyFirst(s)) return null
    const alone = s.slow.calls > 0 && s.slow.alone / s.slow.calls >= FIRST_SHARE
    return {
      evidence: { p95Ns: s.p95Ns, p50Ns: s.p50Ns, maxNs: s.maxNs, calls: s.calls, slowCalls: s.slow.calls, slowAlone: s.slow.alone },
      next: `Run EXPLAIN (ANALYZE, BUFFERS) on it and check its indexes.${alone ? ' Its slow calls are mostly the only query of their trace, so rule out connection or wake-up time first.' : ''}`,
      trace: s.traces.slowest,
      timeAtStakeNs: s.slow.overNs,
    }
  },
  connection(s) {
    if (!mostlyFirst(s) || !(isSlow(s) || s.slow.calls >= CONNECTION_MIN_SLOW)) return null
    return {
      evidence: { slowCalls: s.slow.calls, slowFirst: s.slow.first, p50Ns: s.p50Ns, maxNs: s.maxNs, calls: s.calls },
      next: 'Likely opening a connection or waking an idle database: check pooling and idle suspend before the SQL.',
      trace: s.traces.slowFirst ?? s.traces.slowest,
      timeAtStakeNs: s.slow.firstOverNs,
    }
  },
  busy(s, projectNs) {
    const share = projectNs > 0 ? s.totalNs / projectNs : 0
    // repeated says why it's busy, and what to do about it
    if (!enough(s) || share < BUSY_SHARE || s.p95Ns >= SLOW_NS || isRepeated(s)) return null
    return {
      evidence: { share, totalNs: s.totalNs, calls: s.calls, p95Ns: s.p95Ns },
      next: 'No single call is slow, the total is what costs: cache the result, or call it less often.',
      trace: s.traces.slowest,
      timeAtStakeNs: s.totalNs,
    }
  },
  rows(s) {
    if (!s.rows || s.rows.avg < MANY_ROWS) return null
    return {
      evidence: { avgRows: s.rows.avg, maxRows: s.rows.max, calls: s.calls },
      next: 'Return fewer rows: add a limit, paginate, or aggregate in the database.',
      trace: s.traces.rows ?? s.traces.slowest,
      timeAtStakeNs: s.totalNs * (1 - MANY_ROWS / s.rows.avg),
    }
  },
  failing(s) {
    const ratio = s.calls > 0 ? s.errors / s.calls : 0
    if (s.errors < FAILING_MIN || ratio < FAILING_RATIO) return null
    return {
      evidence: { errors: s.errors, ratio, calls: s.calls },
      next: 'Open a failing trace and read the error on its span.',
      trace: s.traces.error ?? s.traces.slowest,
      timeAtStakeNs: s.errorNs,
    }
  },
}

/**
 * What to optimise, the most time at stake first, in whichever project. One statement can be there under several kinds.
 * `busy` is a share of its own project's time: another project's has nothing to do with it.
 */
export function dbCandidates(statements: readonly DbStatement[], projects: readonly DbProject[]): DbCandidate[] {
  const totals = new Map(projects.map((p) => [p.project.slug, p.totals]))
  const out: DbCandidate[] = []
  for (const s of statements)
    for (const kind of DB_KINDS) {
      const f = RULES[kind](s, totals.get(s.project.slug)?.totalNs ?? 0)
      if (f) out.push({ project: s.project, kind, id: s.id, idKind: s.idKind, summary: s.summary, ...f, timeAtStakeNs: Math.round(f.timeAtStakeNs) })
    }
  return out.sort((a, b) => b.timeAtStakeNs - a.timeAtStakeNs || DB_KINDS.indexOf(a.kind) - DB_KINDS.indexOf(b.kind) || (statementKey(a) < statementKey(b) ? -1 : 1))
}

/** A statement among those of several projects; a slug has no slash. */
export const statementKey = (s: { project: Pick<ProjectName, 'slug'>; id: string }) => `${s.project.slug}/${s.id}`

/** The evidence in words, the same in the app and the CLI. `every`: read among other projects' candidates. */
export function candidateEvidence(c: Pick<DbCandidate, 'kind' | 'evidence'>, every = false): string {
  const e = c.evidence
  const n = formatCount
  switch (c.kind) {
    case 'repeated':
      return `${n(Math.round(e.p95PerTrace))} calls per trace at p95, at most ${n(e.maxPerTrace)} (${n(e.calls)} calls in ${n(e.traces)} traces)`
    case 'slow':
      return `p95 ${formatDuration(e.p95Ns)}, p50 ${formatDuration(e.p50Ns)}, at most ${formatDuration(e.maxNs)}; ${n(e.slowCalls)} of ${n(e.calls)} calls slow`
    case 'connection':
      return `${n(e.slowFirst)} of ${n(e.slowCalls)} slow calls were the first query of their trace; at most ${formatDuration(e.maxNs)}, p50 ${formatDuration(e.p50Ns)}`
    case 'busy':
      return `${formatPercent(e.share)} of ${every ? 'its project’s ' : ''}database time: ${n(e.calls)} calls, ${formatDuration(e.totalNs)} in all, p95 ${formatDuration(e.p95Ns)}`
    case 'rows':
      return `${n(Math.round(e.avgRows))} rows per call on average, at most ${n(e.maxRows)} (${n(e.calls)} calls)`
    case 'failing':
      return `${n(e.errors)} of ${n(e.calls)} calls failed (${formatPercent(e.ratio)})`
  }
}

/** An id as the API gives them: a query hash, or `name-` and a hash of the span name. */
export const DB_ID_RE = /^(?:[0-9a-f]{32}|name-[0-9a-f]{16})$/

/** A statement's example traces, each once per reason. */
export const TRACE_REASONS: readonly [keyof DbStatement['traces'], string][] = [
  ['slowest', 'slowest call'],
  ['slowFirst', 'slow and first'],
  ['repeats', 'most calls'],
  ['rows', 'most rows'],
  ['error', 'failed'],
]
export const exampleTraces = (s: DbStatement) =>
  TRACE_REASONS.flatMap(([k, what]) => {
    const trace = s.traces[k]
    return trace && (k !== 'repeats' || s.perTrace.max > 1) ? [{ what, trace }] : []
  })

export const DB_SORTS = ['total', 'calls', 'p50', 'p95', 'max', 'errors', 'rows', 'repeats', 'statement'] as const
export type DbSort = (typeof DB_SORTS)[number]
const SORT_KEY: Record<Exclude<DbSort, 'statement'>, (s: DbStatement) => number | null> = {
  total: (s) => s.totalNs,
  calls: (s) => s.calls,
  p50: (s) => s.p50Ns,
  p95: (s) => s.p95Ns,
  max: (s) => s.maxNs,
  errors: (s) => s.errors,
  rows: (s) => s.rows?.avg ?? null,
  repeats: (s) => s.perTrace.p95,
}
/** Largest first (names A to Z), or `reverse`; without a value last either way, equal ones by total time. */
export function sortStatements(list: readonly DbStatement[], by: DbSort, reverse = false): DbStatement[] {
  const sign = reverse ? -1 : 1
  const compare = (a: DbStatement, b: DbStatement) => {
    if (by === 'statement') return sign * a.summary.localeCompare(b.summary)
    const x = SORT_KEY[by](a)
    const y = SORT_KEY[by](b)
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    return sign * (y - x)
  }
  return [...list].sort((a, b) => compare(a, b) || b.totalNs - a.totalNs)
}
