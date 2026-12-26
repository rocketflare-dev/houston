// A span's SQL in a details panel: the text the span carries, or the one its hash names, fetched when the panel opens.
import type { TraceRef } from '../../shared/db-insights'
import { toMs } from '../../shared/format'
import type { StatementResponse, TraceResponse } from '../../shared/query/responses'
import { carriedSql } from '../../shared/statement-sql'
import { api, ApiError, withProject } from '../lib/api'
import { useAsync } from '../lib/useAsync'
import { SqlBlock } from './SpanType'
import { Empty, ErrorState, Loading } from './States'

export function SpanSql({ sql, project }: { sql: { text: string } | { hash: string }; project: string | null }) {
  if ('text' in sql) return <SqlBlock text={sql.text} />
  // keyed: another statement's SQL must not show while this one loads
  return <StoredSql key={`${project}/${sql.hash}`} hash={sql.hash} project={project} />
}

/**
 * The SQL stored under a hash. `carrier`: a span of the statement, asked when nothing is stored (or there is no bucket):
 * one that arrived before ingest took the SQL out still carries it.
 */
export function StoredSql({ hash, project, carrier = null }: { hash: string; project: string | null; carrier?: TraceRef | null }) {
  const { data, error, loading, reload } = useAsync(project && `${project}/${hash}/${carrier?.spanId}`, (signal) =>
    api<StatementResponse>(withProject(`/db/statements/${hash}`, project!), { signal }).catch(async (e) => {
      if (!carrier || !(e instanceof ApiError) || !['not_found', 'sql_not_stored'].includes(e.code)) throw e
      const t = await api<TraceResponse>(withProject(`/traces/${carrier.traceId}?ts=${toMs(carrier.ts)}`, project!), { signal }).catch(() => null)
      const text = t && carriedSql(t.spans, carrier)
      if (!text) throw e
      return { hash, text }
    }),
  )
  if (data) return <SqlBlock text={data.text} />
  if (loading) return <Loading label="Loading the SQL…" />
  if (error instanceof ApiError && error.code === 'not_found')
    return (
      <Empty>
        The SQL of this statement isn’t stored. For a span that just arrived, it can take a few seconds.{' '}
        <button type="button" className="link" onClick={reload}>
          Try again
        </button>
      </Empty>
    )
  return error ? <ErrorState error={error} onRetry={reload} /> : null
}
