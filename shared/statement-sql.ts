// A statement's SQL when houston has no stored text of it: spans that arrived before ingest took the SQL out carry it.
import type { TraceRef } from './db-insights.ts'
import { sqlIdentity } from './otlp/sql-identity.ts'
import type { Row } from './query/responses.ts'
import { spanSql } from './span-types.ts'

/** The SQL that one span of a trace carries, literals as `?` like a stored one; null when it carries none. */
export function carriedSql(spans: readonly Row[], at: Pick<TraceRef, 'spanId'>): string | null {
  const span = spans.find((s) => s.span_id === at.spanId)
  const sql = span && spanSql(span)
  if (!sql || !('text' in sql)) return null
  const a = span.attributes as Record<string, unknown>
  return sqlIdentity(sql.text, /^(?:mysql|mariadb)$/i.test(String(a['db.system.name'] ?? a['db.system'])))?.text ?? null
}
