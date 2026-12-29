// One statement with its SQL. When houston has no stored text of it, spans that arrived before ingest took the SQL out
// carry it.
import type { DbCandidate, DbStatement, TraceRef } from './db-insights.ts'
import { sqlIdentity } from './otlp/sql-identity.ts'
import type { TimeRange } from './query/ast.ts'
import { windowParams } from './query/cli-query.ts'
import type { DbQueriesResponse, QueryMeta, Row, StatementResponse, TraceResponse } from './query/responses.ts'
import { spanSql } from './span-types.ts'

/** The SQL that one span of a trace carries, literals as `?` like a stored one; null when it carries none. */
export function carriedSql(spans: readonly Row[], at: Pick<TraceRef, 'spanId'>): string | null {
  const span = spans.find((s) => s.span_id === at.spanId)
  const sql = span && spanSql(span)
  if (!sql || !('text' in sql)) return null
  const a = span.attributes as Record<string, unknown>
  return sqlIdentity(sql.text, /^(?:mysql|mariadb)$/i.test(String(a['db.system.name'] ?? a['db.system'])))?.text ?? null
}

/** Asks the houston API; a refusal is thrown as an ApiFailure. */
export type ApiRequest = <T>(method: string, path: string, o: { query: Record<string, string> }) => Promise<T>
/** `code`: the body's `error`. `status` 0: no answer at all. */
export type ApiFailure = Error & { status: number; code: string }

const isFailure = (e: unknown): e is ApiFailure => e instanceof Error && typeof (e as Partial<ApiFailure>).status === 'number' && typeof (e as Partial<ApiFailure>).code === 'string'
const isDown = (e: ApiFailure) => e.status === 0 || e.status === 429 || e.status >= 500

/** A span name's id has no SQL behind it. */
const isName = (id: string) => id.startsWith('name-')

/** The stored text, else the one its slowest span still carries (stored before ingest hashed it, or never taken out). */
async function statementText(request: ApiRequest, project: string, id: string, s: DbStatement | undefined): Promise<string | null> {
  if (isName(id)) return null
  const stored = await request<StatementResponse>('GET', `/api/db/statements/${id}`, { query: { project } }).catch((e: unknown) => {
    if (isFailure(e) && (e.code === 'not_found' || e.code === 'sql_not_stored')) return null
    throw e
  })
  if (stored) return stored.text
  const at = s?.traces.slowest
  if (!at) return null
  const t = await request<TraceResponse>('GET', `/api/traces/${at.traceId}`, { query: { project, ts: at.ts } }).catch(() => null)
  return (t && carriedSql(t.spans, at)) || null
}

export type StatementAnswer = { id: string; hash: string | null; text: string | null; statement: DbStatement | null; candidates: DbCandidate[]; meta: QueryMeta | null }

/**
 * `db query`: a statement's SQL and numbers. The SQL is worth having when the numbers can't be had (Basin down or not
 * configured): `stats` is then the failure. `answer` null: neither was found.
 */
export async function statementAnswer(request: ApiRequest, o: { project: string; id: string; range: TimeRange }): Promise<{ answer: StatementAnswer | null; stats: DbQueriesResponse | ApiFailure }> {
  const { project, id } = o
  const stats = await request<DbQueriesResponse>('GET', '/api/db/queries', { query: { project, ...windowParams(o.range) } }).catch((e: unknown) => {
    if (isFailure(e) && isDown(e)) return e
    throw e
  })
  const r = stats instanceof Error ? null : stats
  const statement = r?.queries.find((s) => s.id === id)
  const text = await statementText(request, project, id, statement)
  if (!statement && text === null) {
    if (stats instanceof Error) throw stats
    return { answer: null, stats }
  }
  const candidates = r?.candidates.filter((c) => c.id === id) ?? []
  return { answer: { id, hash: statement?.idKind === 'name' ? null : id, text, statement: statement ?? null, candidates, meta: r?.meta ?? null }, stats }
}

export const noStatementText = (id: string) => `No statement ${id} in this window${isName(id) ? '' : ', and no SQL is stored for it'}.`
