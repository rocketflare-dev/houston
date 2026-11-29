// The Logs cube over logs_v1: counts and error counts by service, severity, route and the rest.
import { sql } from 'drizzle-orm'
import { defineCube, type Cube } from 'drizzle-cube/server'
import type { Tables } from '../tables'
import { baseDims, col, countAll, jsonDims, named, scopedSql } from './common'

export function logsCube(t: Tables['logs']): Cube {
  return defineCube('Logs', {
    title: 'Logs',
    description: 'OpenTelemetry log records. An error is severity_number >= 17 (ERROR or FATAL).',
    exampleQuestions: ['How many error logs per service in the last day?', 'Log volume by severity per hour'],
    sql: scopedSql(t),
    dimensions: named({
      ...baseDims(t),
      severity: { title: 'Severity', type: 'string', sql: col(t.severity), description: 'TRACE, DEBUG, INFO, WARN, ERROR or FATAL' },
      severityNumber: { title: 'Severity number', type: 'number', sql: col(t.severityNumber) },
      severityText: { title: 'Severity text', type: 'string', sql: col(t.severityText) },
      body: { title: 'Body', type: 'string', sql: col(t.body) },
      eventName: { title: 'Event name', type: 'string', sql: col(t.eventName) },
      traceId: { title: 'Trace id', type: 'string', sql: col(t.traceId) },
      spanId: { title: 'Span id', type: 'string', sql: col(t.spanId) },
      httpMethod: { title: 'HTTP method', type: 'string', sql: col(t.httpMethod) },
      httpRoute: { title: 'HTTP route', type: 'string', sql: col(t.httpRoute) },
      httpStatus: { title: 'HTTP status', type: 'number', sql: col(t.httpStatus) },
      ...jsonDims(t, 'logs'),
    }),
    measures: named({
      count: { ...countAll(t), title: 'Log lines', synonyms: ['logs', 'log count', 'volume'] },
      errorCount: { title: 'Error logs', type: 'count', sql: col(t.ts), filters: [() => sql`${t.severityNumber} >= 17`], synonyms: ['errors'] },
      // one measure per severity tone (shared/colors.ts severityTone), so a chart's series are fixed and in order
      severityError: { title: 'ERROR / FATAL', type: 'count', sql: col(t.ts), filters: [() => sql`${t.severityNumber} >= 17`], description: 'Log lines at ERROR or FATAL' },
      severityWarn: { title: 'WARN', type: 'count', sql: col(t.ts), filters: [() => sql`${t.severityNumber} >= 13 AND ${t.severityNumber} < 17`], description: 'Log lines at WARN' },
      severityInfo: { title: 'INFO', type: 'count', sql: col(t.ts), filters: [() => sql`${t.severityNumber} >= 9 AND ${t.severityNumber} < 13`], description: 'Log lines at INFO' },
      severityDebug: {
        title: 'DEBUG and below',
        type: 'count',
        sql: col(t.ts),
        filters: [() => sql`(${t.severityNumber} < 9 OR ${t.severityNumber} IS NULL)`],
        description: 'Log lines at DEBUG, TRACE or no severity',
      },
    }),
  })
}
