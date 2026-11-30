// The Spans cube over spans_v1: request rate, errors and latency (ms) by service, route, kind and the rest.
import { sql } from 'drizzle-orm'
import { defineCube, type Cube } from 'drizzle-cube/server'
import type { Tables } from '../tables'
import { baseDims, col, countAll, errorWhere, jsonDims, named, scopedSql } from './common'

export function spansCube(t: Tables['spans']): Cube {
  const ms = () => sql`(${t.durationNs} / 1e6)`
  const pct = (p: number) => () => sql`approx_percentile_cont(${t.durationNs} / 1e6, ${sql.raw(String(p))})`
  return defineCube('Spans', {
    title: 'Spans',
    description: "Trace spans. Durations are in milliseconds; an error is status = 'ERROR'.",
    exampleQuestions: ['p95 latency by service over the last day', 'Error rate per route'],
    sql: scopedSql(t),
    dimensions: named({
      ...baseDims(t),
      spanId: { title: 'Span id', type: 'string', sql: col(t.spanId), primaryKey: true },
      traceId: { title: 'Trace id', type: 'string', sql: col(t.traceId) },
      parentSpanId: { title: 'Parent span id', type: 'string', sql: col(t.parentSpanId) },
      name: { title: 'Span name', type: 'string', sql: col(t.name), synonyms: ['operation'] },
      kind: { title: 'Kind', type: 'string', sql: col(t.kind), description: 'SERVER, CLIENT, INTERNAL, PRODUCER or CONSUMER' },
      status: { title: 'Status', type: 'string', sql: col(t.status), description: 'UNSET, OK or ERROR' },
      statusMessage: { title: 'Status message', type: 'string', sql: col(t.statusMessage) },
      durationMs: { title: 'Duration (ms)', type: 'number', sql: ms },
      httpMethod: { title: 'HTTP method', type: 'string', sql: col(t.httpMethod) },
      httpRoute: { title: 'HTTP route', type: 'string', sql: col(t.httpRoute), synonyms: ['endpoint', 'route'] },
      httpStatus: { title: 'HTTP status', type: 'number', sql: col(t.httpStatus) },
      eventsRaw: { title: 'Events (JSON)', type: 'string', sql: col(t.events), shown: false },
      linksRaw: { title: 'Links (JSON)', type: 'string', sql: col(t.links), shown: false },
      ...jsonDims(t, 'spans'),
    }),
    measures: named({
      count: { ...countAll(t), title: 'Span count', synonyms: ['spans', 'throughput', 'calls'] },
      requests: { title: 'Requests', type: 'count', sql: col(t.ts), filters: [() => sql`${t.kind} = 'SERVER'`], description: 'SERVER spans: requests a service answered', synonyms: ['server spans', 'rpm'] },
      services: { title: 'Services', type: 'number', sql: () => sql`approx_distinct(${t.service})`, description: 'Distinct services (approximate)' },
      errorCount: { title: 'Error spans', type: 'count', sql: col(t.ts), filters: [() => errorWhere(t, 'spans')], synonyms: ['errors'] },
      errorRate: { title: 'Error ratio', type: 'calculated', calculatedSql: '1.0 * {errorCount} / NULLIF({count}, 0)', format: 'percent', description: 'Error spans / spans (0–1)' },
      errorPercent: { title: 'Error rate', synonyms: ['error %', 'error percentage'], type: 'calculated', calculatedSql: '100.0 * {errorCount} / NULLIF({count}, 0)', description: 'Error spans / spans as a percentage (0–100): for number tiles and tables' },
      avgDurationMs: { title: 'Avg latency', description: 'Milliseconds', type: 'avg', sql: ms, synonyms: ['latency', 'mean latency'] },
      p50DurationMs: { title: 'p50 latency', description: 'Milliseconds', type: 'number', sql: pct(0.5), synonyms: ['median latency', 'p50 duration'] },
      p95DurationMs: { title: 'p95 latency', description: 'Milliseconds', type: 'number', sql: pct(0.95), synonyms: ['p95 duration'] },
      p99DurationMs: { title: 'p99 latency', description: 'Milliseconds', type: 'number', sql: pct(0.99), synonyms: ['p99 duration'] },
    }),
  })
}
