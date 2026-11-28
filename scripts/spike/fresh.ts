// Freshness: sends a small marked batch, then polls Basin SQL until it is visible.
// Usage: node --experimental-strip-types scripts/spike/fresh.ts [--runs 5] [--poll 5] [--invalid]
// --invalid also sends rows that break the schema (to see what happens to them).
import { parseArgs } from 'node:util'
import { env, TABLE } from './env.ts'
import { pct, sql } from './basin.ts'

const { values } = parseArgs({
  options: { runs: { type: 'string', default: '5' }, poll: { type: 'string', default: '5' }, invalid: { type: 'boolean', default: false } },
})
const url = env('SPIKE_INGEST_URL')
const token = env('SPIKE_INGEST_TOKEN')
const pollMs = Number(values.poll) * 1000
const lags: number[] = []

for (let r = 0; r < Number(values.runs); r++) {
  const marker = `fresh-${Date.now()}-${r}`
  const now = new Date().toISOString()
  const good = Array.from({ length: 10 }, (_, i) => ({ project_id: 'p_fresh', ts: now, service: 'probe', severity: 'INFO', body: marker, attributes: { i } }))
  const bad = values.invalid
    ? [
        { project_id: 'p_fresh', ts: now, service: 'probe', severity: 'INFO', body: `${marker}-badstatus`, http_status: '200' },
        { ts: now, service: 'probe', severity: 'INFO', body: `${marker}-noproject` },
        { project_id: 'p_fresh', ts: 'yesterday', service: 'probe', severity: 'INFO', body: `${marker}-badts` },
        { project_id: 'p_fresh', ts: Date.now(), service: 'probe', severity: 'INFO', body: `${marker}-epochts` },
        { project_id: 'p_fresh', ts: '2026-11-28 10:00:00', service: 'probe', severity: 'INFO', body: `${marker}-spacets` },
        { project_id: 'p_fresh', ts: now, service: 'probe', severity: 'INFO', body: `${marker}-extra`, unknown_col: 1 },
        { project_id: 'p_fresh', ts: now, service: 'probe', severity: 'INFO', body: `${marker}-strattrs`, attributes: '{"a":1}' },
      ]
    : []
  const t0 = Date.now()
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify([...good, ...bad]) })
  console.log(`run ${r}: ingest ${res.status} ${(await res.text()).slice(0, 200)}`)
  for (;;) {
    await new Promise(x => setTimeout(x, pollMs))
    const q = await sql(`SELECT body, COUNT(*) AS n FROM ${TABLE} WHERE project_id = 'p_fresh' AND body LIKE '${marker}%' AND __ingest_ts >= '${new Date(t0 - 60_000).toISOString()}' GROUP BY body`)
    if (q.error) console.log(`  poll error: ${q.error}`)
    if (q.rows.length) {
      const lag = (Date.now() - t0) / 1000
      lags.push(lag)
      console.log(`  visible after ${lag.toFixed(0)} s: ${JSON.stringify(q.rows)}`)
      break
    }
    if (Date.now() - t0 > 15 * 60_000) {
      console.log('  not visible after 15 min')
      break
    }
  }
}
if (lags.length) console.log(JSON.stringify({ runs: lags.length, p50: pct(lags, 50), p95: pct(lags, 95), min: Math.min(...lags), max: Math.max(...lags) }))
