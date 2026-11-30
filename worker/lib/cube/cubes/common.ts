// What every cube shares: the scoped base query, the project dimensions, ts, the resource columns and json reads.
import { getTableColumns, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import type { Dimension, Measure, QueryContext } from 'drizzle-cube/server'
import type { Signal } from '../../../../shared/query/ast'
import { ERROR_WHEN } from '../../../../shared/signals'
import { JSON_GET_MAX_BYTES, num, str } from '../../query/compile'
import { projectCase, scopedWhere, type CubeContext } from '../scope'
import type { SignalTable } from '../tables'

export const cubeCtx = (ctx: QueryContext) => ctx.securityContext as unknown as CubeContext

/** The cube's FROM and WHERE: every query on it is bounded by scope.ts. */
export const scopedSql = (t: SignalTable) => (ctx: QueryContext) => ({ from: t, where: scopedWhere(t, cubeCtx(ctx)) })

type Kind = 'string' | 'number' | 'boolean'

/**
 * One key of a json column, read as Basin types it (`json_get_str|float|bool`); keys are flat (`http.route`). A row
 * whose json is over `JSON_GET_MAX_BYTES` reads as NULL rather than failing the query: compile.ts `guardJson`, with
 * drizzle rendering the column.
 */
export function jsonGet(col: AnyColumn, key: string, kind: Kind = 'string'): SQL {
  const fn = { string: 'json_get_str', number: 'json_get_float', boolean: 'json_get_bool' }[kind]
  return sql`CASE WHEN octet_length(${col}) <= ${sql.raw(String(JSON_GET_MAX_BYTES))} THEN ${sql.raw(fn)}(${col}, ${sql.raw(str(key))}) END`
}

/** The signal's error rule (shared/signals.ts ERROR_WHEN) on its table, as compile.ts renders it. */
export function errorWhere(t: SignalTable, signal: Exclude<Signal, 'metrics'>): SQL {
  const e = ERROR_WHEN[signal]!
  const c = Object.values(getTableColumns(t)).find((x) => x.name === e.field)
  if (!c) throw new Error(`no column ${e.field}`)
  return sql`${c} ${sql.raw(e.op === 'gte' ? '>=' : '=')} ${sql.raw(typeof e.value === 'number' ? num(e.value) : str(e.value))}`
}

export type Dims = Record<string, Omit<Dimension, 'name'>>
export type Measures = Record<string, Omit<Measure, 'name'>>

/** Fills each member's `name` from its key. */
export const named = <T extends object>(m: Record<string, T>) =>
  Object.fromEntries(Object.entries(m).map(([name, d]) => [name, { name, ...d }])) as Record<string, T & { name: string }>

export const col = (c: AnyColumn) => () => c

/** project (slug), projectName, projectId (hidden), ts, and the resource columns every signal promotes. */
export function baseDims(t: SignalTable): Dims {
  return {
    project: { title: 'Project', type: 'string', sql: (ctx) => projectCase(t, cubeCtx(ctx), 'slug'), description: 'Project slug' },
    projectName: { title: 'Project name', type: 'string', sql: (ctx) => projectCase(t, cubeCtx(ctx), 'name') },
    projectId: { title: 'Project id', type: 'string', sql: col(t.projectId), shown: false },
    ts: { title: 'Time', type: 'time', sql: col(t.ts), granularities: ['minute', 'hour', 'day', 'week', 'month'] },
    service: { title: 'Service', type: 'string', sql: col(t.service), synonyms: ['service.name', 'app'] },
    env: { title: 'Environment', type: 'string', sql: col(t.env), synonyms: ['deployment.environment'] },
    host: { title: 'Host', type: 'string', sql: col(t.host), synonyms: ['host.name'] },
    serviceVersion: { title: 'Service version', type: 'string', sql: col(t.serviceVersion), synonyms: ['service.version'] },
    scope: { title: 'Instrumentation scope', type: 'string', sql: col(t.scope) },
    resourceRaw: { title: 'Resource (JSON)', type: 'string', sql: col(t.resource), shown: false },
    attributesRaw: { title: 'Attributes (JSON)', type: 'string', sql: col(t.attributes), shown: false },
  }
}

/** Semantic-convention keys worth a dimension, beyond the ones ingest promotes to columns (shared/otlp/semconv.ts). */
const RESOURCE_KEYS: [string, string, string][] = [
  ['cloudRegion', 'cloud.region', 'Cloud region'],
  ['sdkLanguage', 'telemetry.sdk.language', 'SDK language'],
  ['k8sNamespace', 'k8s.namespace.name', 'Kubernetes namespace'],
]
const ATTRIBUTE_KEYS: Record<'logs' | 'spans' | 'metrics', [string, string, string, Kind?][]> = {
  logs: [
    ['exceptionType', 'exception.type', 'Exception type'],
    ['codeFunction', 'code.function.name', 'Code function'],
  ],
  spans: [
    ['urlPath', 'url.path', 'URL path'],
    ['serverAddress', 'server.address', 'Server address'],
    ['dbSystem', 'db.system.name', 'Database system'],
    ['dbOperation', 'db.operation.name', 'Database operation'],
    ['rpcMethod', 'rpc.method', 'RPC method'],
    ['errorType', 'error.type', 'Error type'],
    ['genAiModel', 'gen_ai.request.model', 'Gen AI model'],
    ['genAiInputTokens', 'gen_ai.usage.input_tokens', 'Gen AI input tokens', 'number'],
    ['genAiOutputTokens', 'gen_ai.usage.output_tokens', 'Gen AI output tokens', 'number'],
  ],
  metrics: [
    ['httpRoute', 'http.route', 'HTTP route'],
    ['httpMethod', 'http.request.method', 'HTTP method'],
    ['httpStatus', 'http.response.status_code', 'HTTP status', 'number'],
    ['dbSystem', 'db.system.name', 'Database system'],
    ['dbOperation', 'db.operation.name', 'Database operation'],
    ['genAiModel', 'gen_ai.request.model', 'Gen AI model'],
    ['genAiProvider', 'gen_ai.provider.name', 'Gen AI provider'],
    ['genAiOperation', 'gen_ai.operation.name', 'Gen AI operation'],
    ['tokenType', 'gen_ai.token.type', 'Token type'],
    ['errorType', 'error.type', 'Error type'],
  ],
}

/** The fixed json dimensions for a signal: resource keys, then its attribute keys. */
export function jsonDims(t: SignalTable, signal: 'logs' | 'spans' | 'metrics'): Dims {
  const out: Dims = {}
  for (const [name, key, title] of RESOURCE_KEYS) out[name] = { title, type: 'string', sql: () => jsonGet(t.resource, key), synonyms: [key] }
  for (const [name, key, title, kind = 'string'] of ATTRIBUTE_KEYS[signal]) out[name] = { title, type: kind, sql: () => jsonGet(t.attributes, key, kind), synonyms: [key] }
  return out
}

export const countAll = (t: SignalTable): Omit<Measure, 'name'> => ({ title: 'Count', type: 'count', sql: col(t.ts) })
