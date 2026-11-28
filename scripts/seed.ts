// Seeds a running dev server with realistic OTLP/JSON: logs, multi-service traces (parent/child spans, HTTP and DB
// spans, errors with correlated logs) and metrics (gauge, cumulative sum, histogram), spread over a window ending now.
//
//   node --experimental-strip-types scripts/seed.ts --setup                 # create project "demo" + key in local D1
//   node --experimental-strip-types scripts/seed.ts [--logs 50000] [--traces 5000] [--minutes 60]
//   node --experimental-strip-types scripts/seed.ts --follow [--rate 20]     # a trickle at ~rate logs/s until ^C
//
// The key comes from --key, SEED_KEY, or .seed-key.local (gitignored; written by --setup). --url defaults to
// http://localhost:5299. Keep --minutes ≤ 60: rows are ingested now, and queries only look 60 min past a window's end
// for late rows, so older backfilled rows only show up in windows that reach to within an hour of the seeding.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const root = new URL('..', import.meta.url).pathname
const KEY_FILE = root + '.seed-key.local'

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:5299' },
    key: { type: 'string' },
    logs: { type: 'string', default: '50000' },
    traces: { type: 'string', default: '5000' },
    minutes: { type: 'string', default: '60' },
    follow: { type: 'boolean', default: false },
    rate: { type: 'string', default: '20' },
    setup: { type: 'boolean', default: false },
    project: { type: 'string', default: 'demo' },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (args.help) {
  // the usage is the header comment above
  const head = readFileSync(new URL(import.meta.url), 'utf8').split('\n')
  console.log(head.slice(0, head.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
  process.exit(0)
}

// --- setup: project + key straight into the local D1 (what /api/admin/projects would do) ---
if (args.setup) {
  const slug = args.project!
  const key = 'hs_' + randomBytes(32).toString('base64url')
  const hash = createHash('sha256').update(key).digest('hex')
  const now = Date.now()
  const pid = crypto.randomUUID()
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`
  const sql =
    `INSERT OR IGNORE INTO projects (id, name, slug, created_at) VALUES (${q(pid)}, ${q(slug)}, ${q(slug)}, ${now});` +
    `INSERT INTO api_keys (id, project_id, name, prefix, key_hash, created_at) SELECT ${q(crypto.randomUUID())}, id, 'seed', ${q(key.slice(0, 10))}, ${q(hash)}, ${now} FROM projects WHERE slug = ${q(slug)};`
  execFileSync(root + 'node_modules/.bin/wrangler', ['d1', 'migrations', 'apply', 'DB', '--local'], { cwd: root, stdio: 'ignore', env: { ...process.env, CI: '1' } })
  execFileSync(root + 'node_modules/.bin/wrangler', ['d1', 'execute', 'DB', '--local', '--command', sql], { cwd: root, stdio: 'ignore' })
  writeFileSync(KEY_FILE, key + '\n', { mode: 0o600 })
  console.log(`project "${slug}" ready; key saved to .seed-key.local`)
  process.exit(0)
}

const key = args.key || process.env.SEED_KEY || (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : '')
if (!key) throw new Error('no key: run with --setup first, or pass --key')

// --- randomness (seeded, so runs look alike) ---
let seed = Date.now() % 2147483647
const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647)
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]
const hex = (bytes: number) => Array.from({ length: bytes }, () => Math.floor(rnd() * 256).toString(16).padStart(2, '0')).join('')
/** Log-normal-ish latency around `median` ms. */
const latency = (median: number) => Math.max(0.2, median * Math.exp((rnd() + rnd() + rnd() - 1.5) * 1.2))
const nanos = (ms: number) => (BigInt(Math.round(ms * 1000)) * 1000n).toString()

type Attr = { key: string; value: Record<string, unknown> }
const attr = (key: string, v: string | number | boolean): Attr => ({
  key,
  value: typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
})
const attrs = (o: Record<string, string | number | boolean | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => attr(k, v!))

// --- the pretend system ---
const SERVICES = {
  frontend: { version: '2.14.0', hosts: ['web-1', 'web-2'], lang: 'nodejs' },
  'api-gateway': { version: '1.8.3', hosts: ['gw-1', 'gw-2', 'gw-3'], lang: 'go' },
  checkout: { version: '3.2.1', hosts: ['checkout-1', 'checkout-2'], lang: 'java' },
  payments: { version: '0.9.7', hosts: ['pay-1'], lang: 'python' },
  inventory: { version: '5.0.2', hosts: ['inv-1', 'inv-2'], lang: 'rust' },
  'email-worker': { version: '1.1.0', hosts: ['worker-1'], lang: 'nodejs' },
} as const
type Service = keyof typeof SERVICES
const ENV = 'production'
const resource = (s: Service, host = pick(SERVICES[s].hosts)) => ({
  attributes: attrs({
    'service.name': s,
    'service.version': SERVICES[s].version,
    'deployment.environment.name': ENV,
    'host.name': host,
    'telemetry.sdk.language': SERVICES[s].lang,
    'cloud.region': pick(['eu-west-1', 'us-east-1']),
  }),
})

const ROUTES = [
  { method: 'GET', route: '/api/products', weight: 30, downstream: ['inventory'] },
  { method: 'GET', route: '/api/products/:id', weight: 25, downstream: ['inventory'] },
  { method: 'GET', route: '/api/cart', weight: 15, downstream: ['checkout'] },
  { method: 'POST', route: '/api/cart/items', weight: 10, downstream: ['checkout', 'inventory'] },
  { method: 'POST', route: '/api/checkout', weight: 6, downstream: ['checkout', 'payments', 'inventory'] },
  { method: 'GET', route: '/api/orders/:id', weight: 8, downstream: ['checkout'] },
  { method: 'POST', route: '/api/login', weight: 6, downstream: [] },
] as const
const routeTotal = ROUTES.reduce((a, r) => a + r.weight, 0)
const pickRoute = () => {
  let x = rnd() * routeTotal
  for (const r of ROUTES) if ((x -= r.weight) < 0) return r
  return ROUTES[0]
}
const concrete = (route: string) => route.replace(':id', String(1000 + Math.floor(rnd() * 9000)))
const DOWN_ROUTE: Record<string, { method: string; route: string; median: number; table: string }> = {
  inventory: { method: 'GET', route: '/stock/:sku', median: 12, table: 'stock' },
  checkout: { method: 'POST', route: '/carts/:id', median: 25, table: 'carts' },
  payments: { method: 'POST', route: '/charges', median: 180, table: 'charges' },
}
const ERRORS = [
  { type: 'TimeoutError', message: 'upstream request timed out after 5000ms' },
  { type: 'ConnectionRefused', message: 'connect ECONNREFUSED 10.0.3.7:5432' },
  { type: 'CardDeclined', message: 'card declined: insufficient_funds' },
  { type: 'ValidationError', message: 'quantity must be a positive integer' },
]

type Span = Record<string, unknown> & { _service: Service }
type Log = Record<string, unknown> & { _service: Service }
const SEV = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17, FATAL: 21 } as const
const log = (s: Service, ms: number, sev: keyof typeof SEV, body: string, a: Record<string, string | number | boolean | undefined> = {}, trace?: { traceId: string; spanId: string }): Log => ({
  _service: s,
  timeUnixNano: nanos(ms),
  observedTimeUnixNano: nanos(ms + 5),
  severityNumber: SEV[sev],
  severityText: sev,
  body: { stringValue: body },
  attributes: attrs(a),
  ...(trace ? { traceId: trace.traceId, spanId: trace.spanId } : {}),
})

/** One request through the system: a span tree plus the logs it wrote. */
function trace(startMs: number): { spans: Span[]; logs: Log[] } {
  const traceId = hex(16)
  const r = pickRoute()
  const spans: Span[] = []
  const logs: Log[] = []
  const failing = rnd() < 0.04 ? pick(ERRORS) : null
  const failAt = failing ? pick([...r.downstream, 'api-gateway']) : null
  const span = (s: Service, parent: string | undefined, name: string, kind: number, t0: number, dur: number, a: Record<string, string | number | boolean | undefined>, error?: string) => {
    const id = hex(8)
    spans.push({
      _service: s,
      traceId,
      spanId: id,
      ...(parent ? { parentSpanId: parent } : {}),
      name,
      kind,
      startTimeUnixNano: nanos(t0),
      endTimeUnixNano: nanos(t0 + dur),
      attributes: attrs(a),
      status: error ? { code: 2, message: error } : { code: kind === 2 || kind === 3 ? 1 : 0 },
      ...(error ? { events: [{ timeUnixNano: nanos(t0 + dur - 0.1), name: 'exception', attributes: attrs({ 'exception.type': failing!.type, 'exception.message': error }) }] } : {}),
    })
    return id
  }

  // the frontend calls the gateway, which fans out to the services behind it
  const path = concrete(r.route)
  let t = startMs + 1
  const childDurs: { s: string; t0: number; dur: number }[] = []
  for (const d of r.downstream) {
    const dur = latency(DOWN_ROUTE[d].median)
    childDurs.push({ s: d, t0: t, dur })
    t += dur + latency(1)
  }
  const gwDur = t - startMs + latency(2)
  const status = failing ? (failing.type === 'ValidationError' ? 400 : failing.type === 'CardDeclined' ? 402 : 502) : r.method === 'POST' && r.route === '/api/cart/items' ? 201 : 200
  const feId = span('frontend', undefined, `${r.method}`, 3, startMs - 2, gwDur + 4, { 'http.request.method': r.method, 'url.full': `https://shop.example.com${path}`, 'http.response.status_code': status })
  const gwError = failing && status >= 500 ? failing.message : undefined
  const gwId = span('api-gateway', feId, `${r.method} ${r.route}`, 2, startMs, gwDur, {
    'http.request.method': r.method,
    'http.route': r.route,
    'url.path': path,
    'http.response.status_code': status,
    'user_agent.original': pick(['Mozilla/5.0 (Macintosh)', 'Mozilla/5.0 (Windows NT 10.0)', 'okhttp/4.12.0']),
    'client.address': `203.0.113.${Math.floor(rnd() * 250)}`,
    'user.id': rnd() < 0.7 ? `u_${Math.floor(rnd() * 500)}` : undefined,
  }, gwError)
  if (r.route === '/api/login') logs.push(log('api-gateway', startMs + gwDur / 2, 'INFO', 'user signed in', { 'user.id': `u_${Math.floor(rnd() * 500)}`, method: pick(['password', 'sso']) }, { traceId, spanId: gwId }))

  for (const c of childDurs) {
    const s = c.s as Service
    const dr = DOWN_ROUTE[s]
    const err = failAt === s ? failing!.message : undefined
    const downStatus = err ? (failing!.type === 'ValidationError' ? 400 : failing!.type === 'CardDeclined' ? 402 : 503) : 200
    const clientId = span('api-gateway', gwId, `${dr.method}`, 3, c.t0, c.dur, { 'http.request.method': dr.method, 'server.address': s, 'http.response.status_code': downStatus }, downStatus >= 500 ? err : undefined)
    const srvId = span(s, clientId, `${dr.method} ${dr.route}`, 2, c.t0 + 0.3, c.dur - 0.6, { 'http.request.method': dr.method, 'http.route': dr.route, 'http.response.status_code': downStatus }, err)
    const dbDur = Math.min(c.dur * 0.6, latency(dr.median / 3))
    span(s, srvId, `SELECT ${dr.table}`, 3, c.t0 + 0.5, dbDur, { 'db.system.name': 'postgresql', 'db.collection.name': dr.table, 'db.operation.name': 'SELECT', 'db.query.text': `SELECT * FROM ${dr.table} WHERE id = $1` }, err && failing!.type === 'ConnectionRefused' ? err : undefined)
    if (s === 'payments' && !err) {
      span(s, srvId, 'POST', 3, c.t0 + dbDur + 1, c.dur * 0.3, { 'http.request.method': 'POST', 'server.address': 'psp.example.net', 'http.response.status_code': 200 })
      logs.push(log(s, c.t0 + c.dur - 1, 'INFO', `charge captured`, { 'payment.amount': Math.round(rnd() * 20000) / 100, 'payment.currency': pick(['EUR', 'USD', 'GBP']) }, { traceId, spanId: srvId }))
    }
    logs.push(log(s, c.t0 + 0.4, 'DEBUG', `${dr.method} ${dr.route.replace(':sku', 'SKU-' + Math.floor(rnd() * 999)).replace(':id', String(Math.floor(rnd() * 9999)))}`, { 'http.request.method': dr.method, 'http.route': dr.route }, { traceId, spanId: srvId }))
    if (err) {
      logs.push(log(s, c.t0 + c.dur - 0.5, downStatus >= 500 ? 'ERROR' : 'WARN', `${failing!.type}: ${err}`, { 'error.type': failing!.type, 'http.route': dr.route, 'http.response.status_code': downStatus, retryable: failing!.type === 'TimeoutError' }, { traceId, spanId: srvId }))
      break // the gateway gives up on the rest
    }
  }
  const sev = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO'
  logs.push(log('api-gateway', startMs + gwDur, sev, `${r.method} ${path} ${status} ${Math.round(gwDur)}ms`, { 'http.request.method': r.method, 'http.route': r.route, 'http.response.status_code': status, duration_ms: Math.round(gwDur * 10) / 10 }, { traceId, spanId: gwId }))
  return { spans, logs }
}

/** Logs not tied to a request: workers, cron, health, startup. */
function background(ms: number): Log {
  const x = rnd()
  if (x < 0.25) return log('email-worker', ms, 'INFO', `sent ${pick(['order_confirmation', 'password_reset', 'shipping_update'])} email`, { 'messaging.system': 'queue', 'email.template': pick(['order_confirmation', 'password_reset', 'shipping_update']), attempt: 1 })
  if (x < 0.3) return log('email-worker', ms, 'WARN', 'provider rate limited, backing off', { 'retry.after_ms': 2000, attempt: 2 + Math.floor(rnd() * 3) })
  if (x < 0.55) return log(pick(['checkout', 'inventory', 'payments'] as const), ms, 'DEBUG', 'health check ok', { 'http.route': '/healthz', component: 'probe' })
  if (x < 0.7) return log('inventory', ms, 'INFO', `stock sync: ${Math.floor(rnd() * 400)} skus updated`, { job: 'stock-sync', 'job.duration_ms': Math.round(latency(800)) })
  if (x < 0.8) return log('frontend', ms, pick(['INFO', 'WARN'] as const), pick(['hydration mismatch on /products', 'web vitals: LCP 2.9s', 'feature flag new-checkout evaluated']), { 'browser.name': pick(['Chrome', 'Safari', 'Firefox']), 'feature.flag': rnd() < 0.5 ? 'new-checkout' : undefined })
  if (x < 0.9) return log('checkout', ms, 'INFO', 'cart expired', { 'cart.items': Math.floor(rnd() * 6), 'cart.age_min': Math.floor(rnd() * 120) })
  if (x < 0.97) return log('api-gateway', ms, 'DEBUG', 'config reloaded', { 'config.version': Math.floor(rnd() * 50) })
  if (x < 0.995) return log('payments', ms, 'ERROR', 'webhook signature mismatch', { 'error.type': 'SignatureError', 'webhook.provider': 'psp' })
  return log('inventory', ms, 'FATAL', 'out of memory, restarting', { 'process.memory_mb': 2048 })
}

// --- grouping into OTLP requests ---
const strip = <T extends { _service: Service }>({ _service, ...rest }: T) => rest
function logsBody(logs: Log[]) {
  const groups = new Map<Service, Log[]>()
  for (const l of logs) groups.set(l._service, [...(groups.get(l._service) ?? []), l])
  return { resourceLogs: [...groups].map(([s, ls]) => ({ resource: resource(s), scopeLogs: [{ scope: { name: `${s}.logger`, version: '1.0.0' }, logRecords: ls.map(strip) }] })) }
}
function tracesBody(spans: Span[]) {
  const groups = new Map<Service, Span[]>()
  for (const x of spans) groups.set(x._service, [...(groups.get(x._service) ?? []), x])
  return { resourceSpans: [...groups].map(([s, ss]) => ({ resource: resource(s), scopeSpans: [{ scope: { name: '@opentelemetry/instrumentation-http', version: '0.57.0' }, spans: ss.map(strip) }] })) }
}

/** Per service and host, one point a minute: request counter (cumulative), latency histogram (delta), CPU and memory gauges. */
const counters = new Map<string, number>()
function metricsBody(minuteMs: number, startMs: number) {
  const bounds = [5, 10, 25, 50, 100, 250, 500, 1000]
  const resourceMetrics = []
  for (const s of Object.keys(SERVICES) as Service[]) {
    for (const host of SERVICES[s].hosts) {
      const k = s + host
      const n = Math.floor(50 + rnd() * 150)
      counters.set(k, (counters.get(k) ?? 0) + n)
      const lat = Array.from({ length: n }, () => latency(s === 'payments' ? 180 : 20))
      const counts = bounds.map((_, i) => lat.filter((v) => v <= bounds[i] && (i === 0 || v > bounds[i - 1])).length)
      counts.push(lat.filter((v) => v > bounds[bounds.length - 1]).length)
      const t = nanos(minuteMs)
      resourceMetrics.push({
        resource: resource(s, host),
        scopeMetrics: [{
          scope: { name: 'houston-seed', version: '1' },
          metrics: [
            { name: 'http.server.request.count', unit: '{request}', description: 'Requests served.', sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ startTimeUnixNano: nanos(startMs), timeUnixNano: t, asInt: String(counters.get(k)), attributes: attrs({ 'http.request.method': 'GET' }) }] } },
            { name: 'http.server.request.duration', unit: 'ms', description: 'Request latency.', histogram: { aggregationTemporality: 1, dataPoints: [{ startTimeUnixNano: nanos(minuteMs - 60000), timeUnixNano: t, count: String(n), sum: lat.reduce((a, b) => a + b, 0), min: Math.min(...lat), max: Math.max(...lat), explicitBounds: bounds, bucketCounts: counts.map(String) }] } },
            { name: 'process.cpu.utilization', unit: '1', gauge: { dataPoints: [{ timeUnixNano: t, asDouble: Math.round((0.1 + rnd() * 0.6) * 1000) / 1000 }] } },
            { name: 'process.memory.usage', unit: 'By', gauge: { dataPoints: [{ timeUnixNano: t, asInt: String(Math.floor((200 + rnd() * 300) * 1024 * 1024)) }] } },
          ],
        }],
      })
    }
  }
  return { resourceMetrics }
}

// --- sending ---
let sentRequests = 0
async function post(path: string, body: unknown) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(args.url + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })
    const text = await res.text()
    if (res.ok) {
      sentRequests++
      if (text && text !== '{}' && /rejected/i.test(text)) console.warn(path, text.slice(0, 300))
      return
    }
    if (res.status === 503 && attempt < 5) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
      continue
    }
    throw new Error(`${path}: ${res.status} ${text.slice(0, 300)}`)
  }
}
/** Runs the posts a few at a time. */
async function pool(tasks: (() => Promise<void>)[], n = 6) {
  let i = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < tasks.length) await tasks[i++]()
  }))
}
const chunk = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))

if (!args.follow) {
  const nLogs = Number(args.logs)
  const nTraces = Number(args.traces)
  const minutes = Number(args.minutes)
  if (minutes > 60) console.warn('--minutes > 60: rows older than an hour before now only show in windows that reach to within an hour of now')
  const end = Date.now() - 5000
  const start = end - minutes * 60000
  const t0 = performance.now()

  const spans: Span[] = []
  const logs: Log[] = []
  for (let i = 0; i < nTraces; i++) {
    const ms = start + rnd() * (end - start - 10000)
    const tr = trace(ms)
    spans.push(...tr.spans)
    logs.push(...tr.logs)
  }
  while (logs.length < nLogs) logs.push(background(start + rnd() * (end - start)))
  logs.length = nLogs
  spans.sort((a, b) => (a.startTimeUnixNano as string).localeCompare(b.startTimeUnixNano as string))
  logs.sort((a, b) => (a.timeUnixNano as string).localeCompare(b.timeUnixNano as string))

  const tasks: (() => Promise<void>)[] = []
  // keep a trace's spans together in one request
  const traceGroups = new Map<string, Span[]>()
  for (const s of spans) traceGroups.set(s.traceId as string, [...(traceGroups.get(s.traceId as string) ?? []), s])
  for (const c of chunk([...traceGroups.values()], 100)) tasks.push(() => post('/v1/traces', tracesBody(c.flat())))
  for (const c of chunk(logs, 1000)) tasks.push(() => post('/v1/logs', logsBody(c)))
  for (let m = Math.ceil(start / 60000) * 60000; m <= end; m += 60000) {
    const minute = m
    tasks.push(() => post('/v1/metrics', metricsBody(minute, start)))
  }
  await pool(tasks)
  const points = Math.floor((end - start) / 60000) * Object.values(SERVICES).reduce((a, s) => a + s.hosts.length, 0) * 4
  console.log(`sent ${logs.length} logs, ${nTraces} traces (${spans.length} spans), ~${points} metric points over ${minutes} min in ${sentRequests} requests, ${Math.round(performance.now() - t0)} ms`)
  console.log(`window ${new Date(start).toISOString()} .. ${new Date(end).toISOString()}; rows are queryable ~1-2 min after the send`)
} else {
  const rate = Number(args.rate)
  console.log(`following: ~${rate} logs/s, a trace every few seconds, metrics each minute; ^C to stop`)
  let lastMinute = Math.floor(Date.now() / 60000)
  const start = Date.now()
  for (;;) {
    const now = Date.now()
    const logs: Log[] = []
    const spans: Span[] = []
    const traces = Math.max(1, Math.round(rate / 10))
    for (let i = 0; i < traces; i++) {
      const tr = trace(now - 2000 + rnd() * 1000)
      spans.push(...tr.spans)
      logs.push(...tr.logs)
    }
    while (logs.length < rate * 2) logs.push(background(now - 2000 + rnd() * 2000))
    await Promise.all([post('/v1/logs', logsBody(logs)), post('/v1/traces', tracesBody(spans))])
    const minute = Math.floor(now / 60000)
    if (minute !== lastMinute) {
      lastMinute = minute
      await post('/v1/metrics', metricsBody(minute * 60000, start))
    }
    process.stdout.write(`\r${new Date().toISOString()} ${sentRequests} requests`)
    await new Promise((r) => setTimeout(r, 2000))
  }
}
