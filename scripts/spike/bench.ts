// Runs the spike query set against logs_v1 and prints latency (p50/p95), files and bytes scanned.
// Usage: node --experimental-strip-types scripts/spike/bench.ts --from 2026-01-01T10:00:00Z [--runs 7] [--only q1,q2]
// The window is [from, from + span) with --span in minutes (default 60). The __ingest_ts variants use [from - 5m, from + span + 15m), or --ifrom/--ito
// when the rows were backfilled (ts far behind __ingest_ts, as load.ts does).
import { parseArgs } from 'node:util'
import { TABLE } from './env.ts'
import { pct, sql } from './basin.ts'

const { values } = parseArgs({
  options: {
    from: { type: 'string' },
    span: { type: 'string', default: '60' },
    ifrom: { type: 'string' },
    ito: { type: 'string' },
    runs: { type: 'string', default: '7' },
    only: { type: 'string' },
    project: { type: 'string', default: 'p_alpha' },
    service: { type: 'string', default: 'api' },
  },
})
if (!values.from) throw new Error('--from <RFC3339> required')
const from = new Date(values.from)
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')
const f = iso(from.getTime())
const spanMs = Number(values.span) * 60_000
const t = iso(from.getTime() + spanMs)
const fi = values.ifrom ?? iso(from.getTime() - 5 * 60_000)
const ti = values.ito ?? iso(from.getTime() + spanMs + 15 * 60_000)
const p = values.project
const s = values.service

const W = `ts >= '${f}' AND ts < '${t}'`
const WI = `${W} AND __ingest_ts >= '${fi}' AND __ingest_ts < '${ti}'`

const queries: Record<string, string> = {
  // filtered search over the window, newest first
  q1: `SELECT ts, service, severity, body, trace_id FROM ${TABLE} WHERE project_id = '${p}' AND severity = 'ERROR' AND service = '${s}' AND ${W} ORDER BY ts DESC LIMIT 100`,
  q1i: `SELECT ts, service, severity, body, trace_id FROM ${TABLE} WHERE project_id = '${p}' AND severity = 'ERROR' AND service = '${s}' AND ${WI} ORDER BY ts DESC LIMIT 100`,
  // same filter, no ORDER BY (any 100)
  q1u: `SELECT ts, service, severity, body FROM ${TABLE} WHERE project_id = '${p}' AND severity = 'ERROR' AND service = '${s}' AND ${WI} LIMIT 100`,
  // histogram over the window, 1-minute bins by severity
  q2: `SELECT date_bin(INTERVAL '1 minute', ts, '2000-01-01T00:00:00Z') AS bucket, severity, COUNT(*) AS n FROM ${TABLE} WHERE project_id = '${p}' AND ${W} GROUP BY 1, 2 ORDER BY 1`,
  q2i: `SELECT date_bin(INTERVAL '1 minute', ts, '2000-01-01T00:00:00Z') AS bucket, severity, COUNT(*) AS n FROM ${TABLE} WHERE project_id = '${p}' AND ${WI} GROUP BY 1, 2 ORDER BY 1`,
  // JSON filter + extract on attributes
  q3: `SELECT ts, body, json_get_str(attributes, 'error.type') AS err, json_get_int(attributes, 'duration_ms') AS dur FROM ${TABLE} WHERE project_id = '${p}' AND ${WI} AND json_get_str(attributes, 'error.type') = 'TimeoutError' ORDER BY ts DESC LIMIT 100`,
  q3agg: `SELECT http_route, COUNT(*) AS n, AVG(json_get_int(attributes, 'duration_ms')) AS avg_ms, approx_percentile_cont(json_get_int(attributes, 'duration_ms'), 0.95) AS p95_ms FROM ${TABLE} WHERE project_id = '${p}' AND ${WI} AND http_route IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
  q3nest: `SELECT json_get_str(attributes, 'feature', 'flag') AS flag, COUNT(*) AS n FROM ${TABLE} WHERE project_id = '${p}' AND ${WI} AND json_contains(attributes, 'feature') GROUP BY 1 ORDER BY 2 DESC`,
  // pruning: ts only vs __ingest_ts only vs both, counting the window
  c_ts: `SELECT COUNT(*) AS n FROM ${TABLE} WHERE ${W}`,
  c_ing: `SELECT COUNT(*) AS n FROM ${TABLE} WHERE __ingest_ts >= '${fi}' AND __ingest_ts < '${ti}'`,
  c_both: `SELECT COUNT(*) AS n FROM ${TABLE} WHERE ${WI}`,
  // project filter alone: does it prune anything without partitioning?
  c_proj: `SELECT COUNT(*) AS n FROM ${TABLE} WHERE project_id = 'p_gamma' AND ${WI}`,
  c_all: `SELECT COUNT(*) AS n FROM ${TABLE}`,
  // trace lookup by id (no time filter vs with)
  trace: `SELECT ts, service, body FROM ${TABLE} WHERE project_id = '${p}' AND trace_id = (SELECT trace_id FROM ${TABLE} WHERE project_id = '${p}' AND ${WI} AND trace_id IS NOT NULL LIMIT 1) LIMIT 100`,
}

const runs = Number(values.runs)
const only = values.only?.split(',')
const out: Record<string, unknown>[] = []
for (const [name, q] of Object.entries(queries)) {
  if (only && !only.includes(name)) continue
  const ms: number[] = []
  let last: Awaited<ReturnType<typeof sql>> | undefined
  for (let i = 0; i < runs; i++) {
    last = await sql(q)
    if (last.error) break
    ms.push(last.ms)
  }
  const m = last?.metrics ?? {}
  const row = last?.error
    ? { name, error: last.error }
    : { name, runs: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), min: Math.min(...ms), rows: last?.rows.length, files: m.files_scanned, mb: m.bytes_scanned != null ? +(m.bytes_scanned / 1e6).toFixed(2) : undefined, cache_hits: m.cache_hits, first: ms[0] }
  out.push(row)
  console.log(JSON.stringify(row))
}
console.table(out)
