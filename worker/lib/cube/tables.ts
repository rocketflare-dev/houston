// The Basin tables as drizzle declarations, for drizzle-cube to build SQL against: mirrors of
// basin/{logs,spans,metrics}_v1.schema.json plus the `__ingest_ts` Basin adds. Declarations only: no migrations, no
// driver (queries run through basin-drizzle.ts). json columns arrive as JSON text.
import { bigint, boolean, doublePrecision, integer, pgSchema, text, timestamp } from 'drizzle-orm/pg-core'
import { CompileError, NS_RE } from '../query/compile'

// Basin returns RFC3339 text (trimmed to ms by basinQuery); 'string' mode passes it through as is
const ts = (name: string) => timestamp(name, { mode: 'string' })

function build(ns: string) {
  const s = pgSchema(ns)
  const logs = s.table('logs_v1', {
    projectId: text('project_id').notNull(),
    ts: ts('ts').notNull(),
    ingestTs: ts('__ingest_ts').notNull(),
    service: text('service').notNull(),
    severity: text('severity').notNull(),
    severityNumber: integer('severity_number').notNull(),
    severityText: text('severity_text'),
    body: text('body'),
    eventName: text('event_name'),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    httpMethod: text('http_method'),
    httpRoute: text('http_route'),
    httpStatus: integer('http_status'),
    env: text('env'),
    host: text('host'),
    serviceVersion: text('service_version'),
    scope: text('scope'),
    resource: text('resource'),
    attributes: text('attributes'),
  })
  const spans = s.table('spans_v1', {
    projectId: text('project_id').notNull(),
    ts: ts('ts').notNull(),
    ingestTs: ts('__ingest_ts').notNull(),
    service: text('service').notNull(),
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    parentSpanId: text('parent_span_id'),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    durationNs: bigint('duration_ns', { mode: 'number' }).notNull(),
    status: text('status').notNull(),
    statusMessage: text('status_message'),
    httpMethod: text('http_method'),
    httpRoute: text('http_route'),
    httpStatus: integer('http_status'),
    env: text('env'),
    host: text('host'),
    serviceVersion: text('service_version'),
    scope: text('scope'),
    resource: text('resource'),
    attributes: text('attributes'),
    events: text('events'),
    links: text('links'),
  })
  const metrics = s.table('metrics_v1', {
    projectId: text('project_id').notNull(),
    ts: ts('ts').notNull(),
    ingestTs: ts('__ingest_ts').notNull(),
    startTs: ts('start_ts'),
    service: text('service').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    unit: text('unit'),
    description: text('description'),
    temporality: text('temporality'),
    monotonic: boolean('monotonic'),
    value: doublePrecision('value'),
    count: bigint('count', { mode: 'number' }),
    sum: doublePrecision('sum'),
    min: doublePrecision('min'),
    max: doublePrecision('max'),
    buckets: text('buckets'),
    env: text('env'),
    host: text('host'),
    serviceVersion: text('service_version'),
    scope: text('scope'),
    resource: text('resource'),
    attributes: text('attributes'),
  })
  return { logs, spans, metrics }
}

export type Tables = ReturnType<typeof build>
export type SignalTable = Tables[keyof Tables]

const byNs = new Map<string, Tables>()

/** The tables in a Basin namespace (BASIN_NAMESPACE), built once per isolate. */
export function tables(ns: string): Tables {
  if (!NS_RE.test(ns)) throw new CompileError('bad namespace')
  let t = byNs.get(ns)
  if (!t) byNs.set(ns, (t = build(ns)))
  return t
}
