// The span attributes that hold a statement's SQL, and the one houston puts in its place at ingest: a hash that
// `GET /api/db/statements/:hash` turns back into the text.

/** The current name and the older one; the first present is read. */
export const SQL_TEXT_KEYS = ['db.query.text', 'db.statement'] as const
export const isSqlText = (key: string) => (SQL_TEXT_KEYS as readonly string[]).includes(key)

/** `db.system.name`s whose texts aren't SQL: ingest can't take their values out, so they get no hash. */
export const NOT_SQL_SYSTEMS = ['redis', 'valkey', 'memcached', 'mongodb', 'couchdb', 'elasticsearch', 'opensearch', 'dynamodb', 'aws.dynamodb', 'neo4j'] as const

export const QUERY_HASH = 'houston.db.query_hash'
export const QUERY_HASH_RE = /^[0-9a-f]{32}$/
