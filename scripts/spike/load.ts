// Sends synthetic log rows to the logs_v1 stream over HTTP ingest, in ts order, spread over wall-clock time
// so that __ingest_ts tracks ts (as live ingest would) and the sink writes many roll-interval files.
// Usage: node --experimental-strip-types scripts/spike/load.ts --rows 2000000 --hours 2 --minutes 60
// Env: SPIKE_INGEST_URL (https://<stream-id>.ingest.cloudflare.com), SPIKE_INGEST_TOKEN (Pipelines Send)
import { parseArgs } from 'node:util'
import { env } from './env.ts'
import { generator, type LogRow } from './gen.ts'

const { values } = parseArgs({
  options: {
    rows: { type: 'string', default: '100000' },
    hours: { type: 'string', default: '2' },
    minutes: { type: 'string', default: '10' },
    concurrency: { type: 'string', default: '6' },
    seed: { type: 'string', default: '1' },
  },
})
const rows = Number(values.rows)
const spanMs = Number(values.hours) * 3600_000
const wallMs = Number(values.minutes) * 60_000
const concurrency = Number(values.concurrency)
const url = env('SPIKE_INGEST_URL')
const token = env('SPIKE_INGEST_TOKEN')

const MAX_BYTES = 4 * 1024 * 1024 // under the 5 MB request limit
const TICK_MS = 5000
const ticks = Math.max(1, Math.round(wallMs / TICK_MS))
const perTick = Math.ceil(rows / ticks)
const start = Date.now()
const tsStart = start - spanMs
const row = generator(Number(values.seed))

let sent = 0
let bytes = 0
let failed = 0

async function post(body: string, n: number) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body })
    if (res.ok) {
      sent += n
      bytes += body.length
      return
    }
    const text = await res.text()
    if (res.status < 500 && res.status !== 429) throw new Error(`ingest ${res.status}: ${text.slice(0, 300)}`)
    await new Promise(r => setTimeout(r, 500 * 2 ** attempt))
  }
  failed += n
}

function batches(list: LogRow[]): { body: string; n: number }[] {
  const out: { body: string; n: number }[] = []
  let cur: string[] = []
  let size = 2
  for (const r of list) {
    const s = JSON.stringify(r)
    if (size + s.length + 1 > MAX_BYTES && cur.length) {
      out.push({ body: `[${cur.join(',')}]`, n: cur.length })
      cur = []
      size = 2
    }
    cur.push(s)
    size += s.length + 1
  }
  if (cur.length) out.push({ body: `[${cur.join(',')}]`, n: cur.length })
  return out
}

async function pool(jobs: { body: string; n: number }[]) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (i < jobs.length) {
      const j = jobs[i++]
      await post(j.body, j.n)
    }
  }))
}

for (let t = 0; t < ticks; t++) {
  const due = start + t * TICK_MS
  const wait = due - Date.now()
  if (wait > 0) await new Promise(r => setTimeout(r, wait))
  const n = Math.min(perTick, rows - t * perTick)
  if (n <= 0) break
  const sliceStart = tsStart + (t / ticks) * spanMs
  const sliceMs = spanMs / ticks
  const list: LogRow[] = []
  for (let k = 0; k < n; k++) list.push(row(Math.floor(sliceStart + (k / n) * sliceMs)))
  await pool(batches(list))
  if (t % 12 === 0 || t === ticks - 1) {
    console.log(`${new Date().toISOString()} tick ${t + 1}/${ticks} sent=${sent} failed=${failed} MB=${(bytes / 1e6).toFixed(1)}`)
  }
}
console.log(JSON.stringify({ sent, failed, mb: +(bytes / 1e6).toFixed(1), seconds: Math.round((Date.now() - start) / 1000), tsStart: new Date(tsStart).toISOString(), tsEnd: new Date(start).toISOString() }))
