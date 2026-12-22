// Attribute keys ingest promotes to columns (old and new names; the first that parses wins). flatten.ts takes them out
// of `resource` / `attributes`; the query AST rewrites `res.<key>` / `attr.<key>` to the column (ALIASES).

/** From the resource: every signal. */
export const RESOURCE_PROMOTED = {
  service: ['service.name'],
  env: ['deployment.environment.name', 'deployment.environment'],
  host: ['host.name'],
  service_version: ['service.version'],
} as const

/** From log record and span attributes (the http_* columns; metrics have none). */
export const ATTRIBUTE_PROMOTED = {
  http_method: ['http.request.method', 'http.method'],
  http_route: ['http.route'],
  http_status: ['http.response.status_code', 'http.status_code'],
} as const

/**
 * From log record attributes only: an event is a log record with a name (`LogRecord.event_name`); senders that can't set
 * the field put it in an attribute. The field wins. Spans have no such column, so these stay in a span's attributes.
 */
export const LOG_PROMOTED = { event_name: ['event.name', 'otel.event.name'] } as const

/**
 * `deployment.environment*` in attributes fills `env` only when the resource has none, so there it stays in
 * `attributes` otherwise: not an alias (attr.deployment.environment.name is still read from attributes).
 */
export const ENV_FALLBACK = RESOURCE_PROMOTED.env

const invert = (m: Record<string, readonly string[]>) => Object.fromEntries(Object.entries(m).flatMap(([col, keys]) => keys.map((k) => [k, col])))

/** json column → promoted key → the column it lives in. */
export const ALIASES: { resource: Record<string, string>; attributes: Record<string, string> } = {
  resource: invert(RESOURCE_PROMOTED),
  attributes: invert({ ...ATTRIBUTE_PROMOTED, ...LOG_PROMOTED }),
}
