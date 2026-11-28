// Minimal Basin SQL REST client for the spike. Env: CF_ACCOUNT_ID, BASIN_SQL_TOKEN.
import { BUCKET, env } from './env.ts'

export type QueryResult = {
  ms: number
  rows: Record<string, unknown>[]
  metrics: { files_scanned?: number; bytes_scanned?: number; r2_requests_count?: number; cache_hits?: number }
  error?: string
}

export async function sql(query: string): Promise<QueryResult> {
  const url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${env('CF_ACCOUNT_ID')}/basin-sql/query/${BUCKET}`
  const t0 = performance.now()
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${env('BASIN_SQL_TOKEN')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  const ms = Math.round(performance.now() - t0)
  const json = (await res.json().catch(() => null)) as
    | { success: boolean; result?: { rows: Record<string, unknown>[]; metrics: QueryResult['metrics'] }; errors?: { code: number; message: string }[] }
    | null
  if (!json?.success || !json.result) {
    const e = json?.errors?.map(x => `${x.code} ${x.message}`).join('; ') ?? `HTTP ${res.status}`
    return { ms, rows: [], metrics: {}, error: e }
  }
  return { ms, rows: json.result.rows, metrics: json.result.metrics ?? {} }
}

export function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}
