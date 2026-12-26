// The success bodies of the query, database and monitor routes (worker/query.ts, worker/db.ts,
// worker/llm.ts, worker/monitors.ts), as the Worker sends them:
// the Worker types its responses against these, the SPA and the CLI read them.
import type { DbBucket, DbCandidate, DbProject, DbStatement, DbTotals } from '../db-insights.ts'
import type { LlmBucket, LlmModel, LlmPath, LlmPrices, LlmProject, LlmRow, LlmService, LlmTotals } from '../llm-usage.ts'
import type { GroupStateName, Transition } from '../monitors.ts'
import type { Signal } from './ast.ts'

/** A result row: stream columns by name (json columns parsed, timestamps RFC3339 ms), or an aggregate's columns. */
export type Row = Record<string, unknown>

/** A Basin run's cost and the window it read. */
export type QueryMeta = { ms: number; bytesScanned: number; from: number; to: number }

/** `POST /api/query`: rows, or an aggregate table when the AST has agg. */
export type RowsResponse = { rows: Row[]; meta: QueryMeta }

/**
 * `POST /api/query/histogram` and the monitor series: `bucket` (+ the series field, `other`) and `value` per row.
 * `topN` is the top-N series cut when the series field is high-cardinality, else null.
 */
export type HistogramResponse = { buckets: Row[]; bucketSeconds: number; topN: number | null; meta: QueryMeta }

/** `POST /api/traces/errors`: which of the trace ids have an ERROR span. */
export type TraceErrorsResponse = { traceIds: string[]; meta: QueryMeta }

/** `GET /api/traces/:traceId`: every span (404 `not_found` with the meta when there is none). */
export type TraceResponse = { traceId: string; spans: Row[]; meta: QueryMeta }

export type FacetValue = { value: unknown; count: number }
/** `GET /api/facets/:field`. */
export type FacetsResponse = { field: string; signal: Signal; window: string; values: FacetValue[]; computedAt: number; cached: boolean }

export type ServiceSummary = { service: string; spans: number; spanErrors: number; p50Ns: number | null; p95Ns: number | null; logs: number; logErrors: number }
/** `GET /api/services`: busiest first; meta sums both queries' bytes and takes the slower one's ms. */
export type ServicesResponse = { window: string; services: ServiceSummary[]; meta: QueryMeta }

export type EventSummary = { name: string; count: number; errors: number; services: number; lastSeen: string }
/** `GET /api/events`: every event name in the window, most frequent first (≤ 200). */
export type EventsResponse = { events: EventSummary[]; meta: QueryMeta }

/** `GET /api/monitors/:id/series`, `POST /api/monitors/series`: buckets the size of the monitor's window. */
export type MonitorSeriesResponse = HistogramResponse

/** `POST /api/monitors/test`, `POST /api/monitors/:id/test`: one evaluation now, nothing saved. */
export type MonitorTestResponse = {
  window: { from: number; to: number }
  state: GroupStateName
  value: number | null
  groups: { key: string; value: number | null; state: GroupStateName }[]
  transitions: Transition[]
  notices: number
  truncated: boolean
  meta: { ms: number; bytesScanned: number }
}

/** GET /api/db/statements/:hash: a statement's SQL, literals as `?`. */
export type StatementResponse = { hash: string; text: string }

/**
 * `GET /api/db/queries`: the database statements of a project, or (`?project=*`) of every one, by total time (≤ 200),
 * what to optimise among them, and the window's load per bucket. `projects`: those with calls, by time. meta sums the bytes of the queries it took and gives the slowest one's ms.
 */
export type DbQueriesResponse = { totals: DbTotals; projects: DbProject[]; queries: DbStatement[]; candidates: DbCandidate[]; series: { bucketSeconds: number; buckets: DbBucket[] }; meta: QueryMeta }

/**
 * `GET /api/llm/usage`: the model calls of a project, or (`?project=*`) of every one, each list by cost (≤ 200), and the window's load per bucket and model.
 * Every list has its own percentiles. meta as above.
 */
export type LlmUsageResponse = { totals: LlmTotals; projects: LlmProject[]; models: LlmModel[]; paths: LlmPath[]; services: LlmService[]; rows: LlmRow[]; series: { bucketSeconds: number; buckets: LlmBucket[] }; prices: LlmPrices; meta: QueryMeta }
