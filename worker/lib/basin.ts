// Basin SQL over REST: one POST per query. Parses rows (json columns arrive as JSON text, timestamps as µs RFC3339),
// maps failures to a few kinds, and records bytes scanned and latency in D1 query_stats. `basinRunner` is what callers
// use: config, namespace and the query_stats row in one place.
export type BasinConfig = { accountId: string; token: string; bucket: string; fetch?: typeof fetch; timeoutMs?: number }

export type BasinMetrics = { bytesScanned: number; filesScanned: number }
/** `columns`: the result's column names in SELECT order (from the response schema). */
export type BasinResult = { rows: Record<string, unknown>[]; columns: string[]; ms: number } & BasinMetrics

export type BasinErrorKind = 'not_configured' | 'timeout' | 'bad_query' | 'unauthorized' | 'unavailable'
export class BasinError extends Error {
  constructor(
    readonly kind: BasinErrorKind,
    message: string,
    readonly ms = 0,
  ) {
    super(message)
  }
}
/** HTTP status the API answers with for each kind. */
export const ERROR_STATUS: Record<BasinErrorKind, 400 | 502 | 503 | 504> = { not_configured: 503, timeout: 504, bad_query: 400, unauthorized: 502, unavailable: 502 }

export const DEFAULT_TIMEOUT_MS = 20_000

export function basinConfig(env: Env, f?: typeof fetch): BasinConfig | null {
  if (!env.CF_ACCOUNT_ID || !env.BASIN_SQL_TOKEN || !env.BASIN_BUCKET) return null
  return { accountId: env.CF_ACCOUNT_ID, token: env.BASIN_SQL_TOKEN, bucket: env.BASIN_BUCKET, fetch: f }
}

type Wire = {
  success?: boolean
  result?: { rows?: Record<string, unknown>[]; schema?: { name: string; descriptor?: { type?: { name?: string } } }[]; metrics?: { bytes_scanned?: number; files_scanned?: number } } | null
  errors?: { code?: number; message?: string }[]
}

/** Runs one query. `json` names columns to parse from JSON text. Throws BasinError. */
export async function basinQuery(cfg: BasinConfig | null, sql: string, opts: { json?: string[] } = {}): Promise<BasinResult> {
  if (!cfg) throw new BasinError('not_configured', 'Basin SQL is not configured (CF_ACCOUNT_ID, BASIN_BUCKET, BASIN_SQL_TOKEN)')
  const url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${encodeURIComponent(cfg.accountId)}/basin-sql/query/${encodeURIComponent(cfg.bucket)}`
  const t0 = Date.now()
  const ms = () => Date.now() - t0
  let res: Response
  try {
    res = await (cfg.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: sql }),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })
  } catch (e) {
    const name = (e as Error)?.name
    if (name === 'TimeoutError' || name === 'AbortError') throw new BasinError('timeout', 'query timed out', ms())
    throw new BasinError('unavailable', 'Basin SQL unreachable', ms())
  }
  const body = (await res.json().catch(() => null)) as Wire | null
  if (res.status === 401 || res.status === 403) throw new BasinError('unauthorized', 'Basin SQL refused the token', ms())
  if (!res.ok || !body?.success || !body.result) {
    const message = body?.errors?.map((e) => e.message).filter(Boolean).join('; ') || `HTTP ${res.status}`
    // 4xx with an error body is the query's fault (syntax, types, limits); the rest is the service's
    const kind: BasinErrorKind = res.status >= 400 && res.status < 500 && body?.errors?.length ? 'bad_query' : res.status === 408 || res.status === 504 ? 'timeout' : 'unavailable'
    throw new BasinError(kind, message, ms())
  }
  const r = body.result
  const timestamps = new Set((r.schema ?? []).filter((c) => /^timestamp/i.test(c.descriptor?.type?.name ?? '')).map((c) => c.name))
  return {
    rows: (r.rows ?? []).map((row) => parseRow(row, opts.json ?? [], timestamps)),
    columns: (r.schema ?? []).map((c) => c.name),
    ms: ms(),
    bytesScanned: r.metrics?.bytes_scanned ?? 0,
    filesScanned: r.metrics?.files_scanned ?? 0,
  }
}

/** Basin returns `2026-11-28T19:02:03.968000Z`; rows carry ms precision, so trim to `…03.968Z` like ingest writes. */
export function msTimestamp(v: unknown): unknown {
  if (typeof v !== 'string') return v
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(v)
  if (!m) return v
  const d = new Date(`${m[1]}.${(m[2] ?? '').padEnd(3, '0').slice(0, 3)}${m[3] ?? 'Z'}`)
  return Number.isNaN(d.getTime()) ? v : d.toISOString()
}

export function parseRow(row: Record<string, unknown>, json: string[], timestamps: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row }
  for (const k of json) {
    const v = out[k]
    if (typeof v === 'string') {
      try {
        out[k] = JSON.parse(v)
      } catch {
        // leave it as text
      }
    }
  }
  for (const k of timestamps) if (k in out) out[k] = msTimestamp(out[k])
  return out
}

export type QueryKind = 'events' | 'aggregate' | 'histogram' | 'facet' | 'trace' | 'trace_errors' | 'services' | 'event_names' | 'monitor' | 'monitor_series' | 'ask_keys' | 'cube' | 'db' | 'llm'

/** The Basin namespace the tables live in. */
export const basinNamespace = (env: Pick<Env, 'BASIN_NAMESPACE'>) => env.BASIN_NAMESPACE || 'houston'

export type RunOpts = { kind: QueryKind; projectId: string | null; json?: string[] }
/** Runs one query and books it; throws BasinError. */
export type BasinRunner = (sql: string, o: RunOpts) => Promise<BasinResult>

/**
 * The one way to run Basin SQL: config from `env`, and a query_stats row per query in `waitUntil`, for a success and
 * for a failure (not for `not_configured`: nothing ran). A failed stats write is logged, never thrown.
 */
export function basinRunner(env: Env, waitUntil: (p: Promise<unknown>) => void): BasinRunner {
  const cfg = basinConfig(env)
  const book = (o: RunOpts, s: { ms: number; bytesScanned: number; filesScanned: number; rows: number; error: string | null }) =>
    waitUntil(recordQuery(env.DB, { projectId: o.projectId, kind: o.kind, ...s }).catch((e) => console.error('query_stats', e)))
  return async (sql, o) => {
    try {
      const r = await basinQuery(cfg, sql, { json: o.json })
      book(o, { ms: r.ms, bytesScanned: r.bytesScanned, filesScanned: r.filesScanned, rows: r.rows.length, error: null })
      return r
    } catch (e) {
      if (e instanceof BasinError && e.kind !== 'not_configured') book(o, { ms: e.ms, bytesScanned: 0, filesScanned: 0, rows: 0, error: e.kind })
      throw e
    }
  }
}

/** One row per query: cost (bytes scanned) and latency, ok or the error kind. projectId null = every project (cube). */
export async function recordQuery(db: D1Database, s: { projectId: string | null; kind: QueryKind; ms: number; bytesScanned: number; filesScanned: number; rows: number; error: string | null }, now = Date.now()) {
  await db
    .prepare('INSERT INTO query_stats (project_id, kind, at, ms, bytes_scanned, files_scanned, rows, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(s.projectId, s.kind, now, s.ms, s.bytesScanned, s.filesScanned, s.rows, s.error)
    .run()
}

/** query_stats rows are kept this long. */
export const QUERY_STATS_TTL_MS = 30 * 86400_000
/** Rows one prune statement looks at, and statements per prune (D1 bounds a statement's time). */
export const PRUNE_BATCH = 5000
export const PRUNE_MAX_BATCHES = 10

/**
 * Deletes query_stats rows older than QUERY_STATS_TTL_MS, oldest first, in bounded batches. Rows are written as their
 * queries end, so ids follow `at`: each statement reads only the next PRUNE_BATCH ids rather than scanning for `at`
 * (no index on it). Returns the rows deleted. Run hourly by the cron (worker/lib/monitors/run.ts).
 */
export async function pruneQueryStats(db: D1Database, now = Date.now()): Promise<number> {
  const stmt = db.prepare('DELETE FROM query_stats WHERE id IN (SELECT id FROM (SELECT id, at FROM query_stats ORDER BY id LIMIT ?) WHERE at < ?)')
  let deleted = 0
  for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
    const n = (await stmt.bind(PRUNE_BATCH, now - QUERY_STATS_TTL_MS).run()).meta.changes ?? 0
    deleted += n
    if (n < PRUNE_BATCH) break
  }
  return deleted
}
