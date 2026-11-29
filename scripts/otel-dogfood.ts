// Usage: node --experimental-strip-types scripts/otel-dogfood.ts [--url http://localhost:5299] [--key hs_…]
// Exercises @rocketflare/houston-otel (from otel/src) end to end against a running houston: one Hono request with
// a SQL statement, a transaction, a gen_ai call and pino logs, then a workflow step continuing its trace. Prints
// the trace id to check with `houston trace <id>`. The key comes from --key, SEED_KEY or .seed-key.local.
import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Hono } from 'hono'
// @ts-expect-error pino's browser build has no type declarations of its own
import pinoBrowser from 'pino/browser.js'
import { traceGenAi } from '../otel/src/genai.ts'
import { houstonMiddleware } from '../otel/src/hono.ts'
import { createHouston, withStep } from '../otel/src/index.ts'
import { pinoTransmit } from '../otel/src/pino.ts'
import { instrumentPgClient } from '../otel/src/sql.ts'

const { values: args } = parseArgs({ options: { url: { type: 'string', default: 'http://localhost:5299' }, key: { type: 'string' } } })
const keyFile = new URL('../.seed-key.local', import.meta.url)
const key = args.key || process.env.SEED_KEY || (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '')
if (!key) throw new Error('no ingest key: pass --key, set SEED_KEY, or run scripts/seed.ts --setup')

const failures: string[] = []
// ingest's answers: what it accepted per signal, and any rows it rejected (partialSuccess)
const answers: { path: string; status: number; records: number; rejected: number }[] = []
const houston = createHouston({
  fetch: async (input, init) => {
    const res = await fetch(input, init)
    const text = await res.clone().text()
    const partial = (text ? JSON.parse(text) : {}).partialSuccess ?? {}
    const body = String(init?.body ?? '')
    const records = new URL(String(input)).pathname === '/v1/traces' ? (body.match(/"startTimeUnixNano":/g) ?? []).length : (body.match(/"observedTimeUnixNano":/g) ?? []).length
    answers.push({ path: new URL(String(input)).pathname, status: res.status, records, rejected: Number(partial.rejectedSpans ?? partial.rejectedLogRecords ?? 0) })
    return res
  },
  endpoint: args.url,
  apiKey: key,
  serviceName: 'otel-dogfood',
  serviceVersion: '0.1.0',
  environment: 'dev',
  onExportError: (error, signal) => failures.push(`${signal}: ${error instanceof Error ? error.message : String(error)}`),
})

const log = (pinoBrowser as (o: unknown) => { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void })({
  level: 'info',
  browser: { asObject: true, write: () => {}, transmit: pinoTransmit(houston) },
})

// a pg-shaped client standing in for a database: a few ms per round trip
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const db = instrumentPgClient(houston, {
  options: { host: 'db.example.test' },
  query: async (text: string, _params?: unknown[]) => {
    await wait(text.startsWith('select') ? 12 : 4)
    return { rows: text.startsWith('select') ? [{ id: 1 }, { id: 2 }] : [] }
  },
})

let traceparent: string | undefined
const app = new Hono()
app.use('*', houstonMiddleware(houston))
app.post('/api/orders/:id/summary', async (c) => {
  traceparent = houston.traceparent()
  log.info({ order: c.req.param('id') }, 'summarising order')
  await db.query('select * from "orders" where id = $1', ['secret-param-never-sent'])
  await db.query('begin')
  await db.query("select set_config('app.tenant_id', $1, true)", ['t-1'])
  await db.query('update "orders" set summarised_at = now() where id = $1', ['secret-param-never-sent'])
  await db.query('commit')
  await traceGenAi(
    houston,
    { provider: 'anthropic', model: 'model-a', maxTokens: 256, attributes: { 'gen_ai.input.messages': 'prompt never sent' } },
    async () => (await wait(40), { model: 'model-a-1', usage: { in: 120, out: 48 }, stop: 'end_turn' }),
    (r) => ({ responseModel: r.model, inputTokens: r.usage.in, outputTokens: r.usage.out, finishReasons: [r.stop] }),
  )
  log.warn('summary took a while')
  return c.json({ ok: true })
})

const pending: Promise<unknown>[] = []
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} }
const res = await app.request('https://shop.example.test/api/orders/42/summary', { method: 'POST' }, {}, ctx as never)
await Promise.all(pending)

// a workflow step, later and elsewhere, continuing the request's trace from its payload
await withStep(houston, 'notify', async () => {
  await db.query('insert into "notifications" ("order_id") values ($1)', ['secret-param-never-sent'])
  houston.log.info('notified')
}, { traceparent })

const traceId = traceparent?.split('-')[1]
console.log(JSON.stringify({ status: res.status, traceId, exportFailures: failures, ingest: answers }, null, 1))
if (failures.length || answers.some((a) => a.status !== 200 || a.rejected > 0)) process.exit(1)
