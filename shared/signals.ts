// What each signal's table means, wherever it is read: what an error is, and the bounds every Basin query carries
// (projects, the ts window, the __ingest_ts margin). As data: compile.ts and the cubes render the SQL with their own
// quoting, the SPA and the CLI evaluate it in memory or use it as a filter.
import type { Signal } from './query/ast.ts'
import { compileMatcher, type Row } from './query/match.ts'

/** An error row, as a filter of the query AST (so it can be a link's filter as is). */
export type ErrorWhen = { field: string; op: 'eq' | 'gte'; value: string | number }

/** logs: ERROR and FATAL (severity_number 17–24); spans: status ERROR; metrics have no errors. */
export const ERROR_WHEN: Record<Signal, ErrorWhen | null> = {
  logs: { field: 'severity_number', op: 'gte', value: 17 },
  spans: { field: 'status', op: 'eq', value: 'ERROR' },
  metrics: null,
}

const errorMatchers = Object.fromEntries(
  (Object.keys(ERROR_WHEN) as Signal[]).map((s) => [s, ERROR_WHEN[s] ? compileMatcher({ signal: s, filters: [ERROR_WHEN[s]!] }) : () => false]),
) as Record<Signal, (row: Row) => boolean>

/** The row is an error of its signal (the same rule as the SQL). */
export const isError = (signal: Signal, row: Row) => errorMatchers[signal](row)

/**
 * Rows land in __ingest_ts order, not ts order: exporters batch and clocks skew (rows ingested a little before their
 * ts), and retries and backfills arrive late. The __ingest_ts window is [from − before, to + after); the upper bound is
 * left out when it would be in the future. Too tight loses rows silently (docs/basin-spike.md).
 */
export const INGEST_MARGIN = { beforeMs: 10 * 60_000, afterMs: 60 * 60_000 } as const

/** One bound: `project_id IN (…)`, or a timestamp column against epoch ms. */
export type Bound = { column: 'project_id'; op: 'in'; value: string[] } | { column: 'ts' | '__ingest_ts'; op: 'gte' | 'lt'; value: number }

/**
 * The bounds on every Basin query: the projects, `ts` in [from, to), `__ingest_ts` from `from − INGEST_MARGIN.before`
 * and, when that is in the past, before `to + INGEST_MARGIN.after`. No projects is an empty list (matches nothing).
 */
export function scopeBounds(projectIds: readonly string[], window: { from: number; to: number }, now: number): Bound[] {
  const { from, to } = window
  const b: Bound[] = [
    { column: 'project_id', op: 'in', value: [...projectIds] },
    { column: 'ts', op: 'gte', value: from },
    { column: 'ts', op: 'lt', value: to },
    { column: '__ingest_ts', op: 'gte', value: from - INGEST_MARGIN.beforeMs },
  ]
  if (to + INGEST_MARGIN.afterMs < now) b.push({ column: '__ingest_ts', op: 'lt', value: to + INGEST_MARGIN.afterMs })
  return b
}
