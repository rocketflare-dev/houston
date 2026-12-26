// Seeds a running dev server with realistic OTLP/JSON: logs, multi-service traces (parent/child spans, HTTP, DB with
// transactions and every kind of candidate the Database page looks for, gen AI calls on several models, cron ticks and queue batches,
// errors with correlated logs) and metrics (gauge, cumulative sum, histogram), spread over a window ending now.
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
const attr = (key: string, v: string | number | boolean | string[]): Attr => ({
  key,
  value: Array.isArray(v) ? { arrayValue: { values: v.map((x) => ({ stringValue: x })) } } : typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
})
const attrs = (o: Record<string, string | number | boolean | string[] | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => attr(k, v!))

// --- the pretend system ---
const SERVICES = {
  frontend: { version: '2.14.0', hosts: ['web-1', 'web-2'], lang: 'nodejs' },
  'api-gateway': { version: '1.8.3', hosts: ['gw-1', 'gw-2', 'gw-3'], lang: 'go' },
  checkout: { version: '3.2.1', hosts: ['checkout-1', 'checkout-2'], lang: 'java' },
  payments: { version: '0.9.7', hosts: ['pay-1'], lang: 'python' },
  inventory: { version: '5.0.2', hosts: ['inv-1', 'inv-2'], lang: 'rust' },
  'email-worker': { version: '1.1.0', hosts: ['worker-1'], lang: 'nodejs' },
  recommender: { version: '0.4.2', hosts: ['rec-1'], lang: 'python' },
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
  { method: 'GET', route: '/api/recommendations', weight: 8, downstream: ['recommender'] },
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
  recommender: { method: 'POST', route: '/suggest', median: 900, table: 'purchases' },
}

const DB_HOST = 'db.internal.example.com'
/** Statements a service runs for a request: [operation, table, query text, rows]. */
const QUERIES: Record<string, [string, string, string, () => number][]> = {
  inventory: [
    ['SELECT', 'stock', 'SELECT sku, warehouse_id, quantity, reserved FROM stock WHERE sku = $1 AND warehouse_id = ANY($2) ORDER BY quantity DESC LIMIT 5', () => 1 + Math.floor(rnd() * 4)],
    ['SELECT', 'products', 'SELECT p.id, p.name, p.price_cents FROM products p LEFT JOIN product_flags f ON f.product_id = p.id AND f.flag = $2 WHERE p.id = $1', () => 1],
  ],
  checkout: [
    ['SELECT', 'carts', 'SELECT c.id, c.user_id, c.updated_at, count(i.id) AS items FROM carts c JOIN cart_items i ON i.cart_id = c.id WHERE c.id = $1 GROUP BY c.id', () => 1],
    ['UPDATE', 'carts', 'UPDATE carts SET updated_at = now(), item_count = item_count + $2 WHERE id = $1 RETURNING item_count', () => 1],
    ['INSERT', 'cart_items', 'INSERT INTO cart_items (cart_id, sku, quantity) VALUES ($1, $2, $3) ON CONFLICT (cart_id, sku) DO UPDATE SET quantity = cart_items.quantity + excluded.quantity', () => 1],
  ],
  payments: [
    ['SELECT', 'charges', "SELECT id, status FROM charges WHERE idempotency_key = $1 AND created_at > now() - interval '1 day'", () => Math.floor(rnd() * 2)],
    ['INSERT', 'charges', 'INSERT INTO charges (id, order_id, amount_cents, currency, status) VALUES ($1, $2, $3, $4, $5)', () => 1],
  ],
  recommender: [['SELECT', 'purchases', 'SELECT sku, count(*) AS n FROM purchases WHERE user_id = $1 AND created_at > $2 GROUP BY sku ORDER BY n DESC LIMIT 20', () => Math.floor(rnd() * 20)]],
  'email-worker': [['SELECT', 'users', 'SELECT id, email_verified, locale FROM users WHERE id = $1', () => 1]],
}
const dbAttrs = (op: string, table: string, text: string, rows: number) => ({
  'db.system.name': 'postgresql',
  'db.operation.name': op,
  'db.collection.name': table,
  'db.query.summary': `${op} ${table}`,
  'db.query.text': text,
  'db.response.returned_rows': rows,
  'server.address': DB_HOST,
  'server.port': 5432,
})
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

  // the frontend calls the gateway, which looks the session up and fans out to the services behind it
  const path = concrete(r.route)
  const session = r.route === '/api/login' ? 0 : latency(40)
  let t = startMs + 1 + session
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
  if (session) span('api-gateway', gwId, 'SELECT sessions', 3, startMs + 0.5, session, dbAttrs('SELECT', 'sessions', 'SELECT s.id, s.user_id, s.expires_at, u.locale FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()', 1))
  if (r.route === '/api/login') logs.push(log('api-gateway', startMs + gwDur / 2, 'INFO', 'user signed in', { 'user.id': `u_${Math.floor(rnd() * 500)}`, method: pick(['password', 'sso']) }, { traceId, spanId: gwId }))

  for (const c of childDurs) {
    const s = c.s as Service
    const dr = DOWN_ROUTE[s]
    const err = failAt === s ? failing!.message : undefined
    const downStatus = err ? (failing!.type === 'ValidationError' ? 400 : failing!.type === 'CardDeclined' ? 402 : 503) : 200
    const clientId = span('api-gateway', gwId, `${dr.method}`, 3, c.t0, c.dur, { 'http.request.method': dr.method, 'server.address': s, 'http.response.status_code': downStatus }, downStatus >= 500 ? err : undefined)
    const srvId = span(s, clientId, `${dr.method} ${dr.route}`, 2, c.t0 + 0.3, c.dur - 0.6, { 'http.request.method': dr.method, 'http.route': dr.route, 'http.response.status_code': downStatus }, err)
    // its statements, one after another; writes go in a transaction span
    const qs = QUERIES[s] ?? []
    const reads = qs.filter((q) => q[0] === 'SELECT')
    const writes = r.method === 'POST' ? qs.filter((q) => q[0] !== 'SELECT') : []
    let at = c.t0 + 0.5
    let dbDur = 0
    const dbFail = err && failing!.type === 'ConnectionRefused' ? err : undefined
    for (const [op, table, text, rows] of reads.slice(0, s === 'recommender' ? 1 : 1 + Math.floor(rnd() * reads.length))) {
      const d = Math.min(c.dur * 0.3, latency(dr.median / 6))
      span(s, srvId, `${op} ${table}`, 3, at, d, dbAttrs(op, table, text, rows()), dbFail)
      at += d + 0.2
      dbDur += d
      if (dbFail) break
    }
    if (writes.length && !err) {
      const tx = span(s, srvId, 'transaction', 1, at, 0, { 'db.transaction.settings': 'statement_timeout' })
      const t0 = at
      for (const [op, table, text, rows] of writes) {
        const d = latency(dr.median / 8)
        span(s, tx, `${op} ${table}`, 3, at + 0.3, d, dbAttrs(op, table, text, rows()))
        at += d + 0.4
      }
      const txSpan = spans.find((x) => x.spanId === tx)!
      txSpan.endTimeUnixNano = nanos(at + 0.5)
      dbDur += at - t0
    }
    if (s === 'recommender' && !err) {
      // the model call: most of the request
      const inTok = 600 + Math.floor(rnd() * 3000)
      const outTok = 40 + Math.floor(rnd() * 400)
      const d = Math.max(1, c.dur - dbDur - 2)
      span(s, srvId, 'chat chat-small-v2', 3, at + 0.5, d, {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'example-ai',
        'gen_ai.request.model': 'chat-small-v2',
        'gen_ai.response.model': 'chat-small-v2-0915',
        'gen_ai.request.max_tokens': 512,
        'gen_ai.usage.input_tokens': inTok,
        'gen_ai.usage.output_tokens': outTok,
        'gen_ai.response.finish_reasons': rnd() < 0.9 ? 'stop' : 'length',
        'server.address': 'models.example.net',
      })
      logs.push(log(s, at + d, 'INFO', `suggested ${Math.floor(rnd() * 8) + 1} products`, { 'gen_ai.usage.output_tokens': outTok }, { traceId, spanId: srvId }))
    }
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

/** A cron tick: an INTERNAL root (`faas.trigger=timer`) with reads and a transaction; now and then a write fails. */
function cronTrace(startMs: number): { spans: Span[]; logs: Log[] } {
  const traceId = hex(16)
  const spans: Span[] = []
  const logs: Log[] = []
  const s: Service = 'inventory'
  const mk = (parent: string | undefined, name: string, kind: number, t0: number, dur: number, a: Record<string, string | number | boolean | undefined>, error?: { type: string; message: string }) => {
    const id = hex(8)
    spans.push({
      _service: s, traceId, spanId: id, ...(parent ? { parentSpanId: parent } : {}), name, kind,
      startTimeUnixNano: nanos(t0), endTimeUnixNano: nanos(t0 + dur), attributes: attrs(a),
      status: error ? { code: 2, message: error.message } : { code: 0 },
      ...(error ? { events: [{ timeUnixNano: nanos(t0 + dur - 0.1), name: 'exception', attributes: attrs({ 'exception.type': error.type, 'exception.message': error.message }) }] } : {}),
    })
    return id
  }
  const cron = '*/5 * * * *'
  const fail = rnd() < 0.2 ? { type: 'DeadlockDetected', message: 'deadlock detected while updating stock' } : undefined
  const read = latency(25)
  const n = 40 + Math.floor(rnd() * 300)
  const writes = 2 + Math.floor(rnd() * 3)
  const wDur = Array.from({ length: writes }, () => latency(6))
  const total = 2 + read + wDur.reduce((a, b) => a + b, 0) + writes * 0.5 + 4
  const root = mk(undefined, `cron ${cron}`, 1, startMs, total, { 'faas.trigger': 'timer', 'faas.cron': cron, job: 'stock-sync' })
  mk(root, 'SELECT stock', 3, startMs + 1, read, dbAttrs('SELECT', 'stock', 'SELECT sku, quantity FROM stock WHERE synced_at < now() - interval \'5 minutes\' ORDER BY synced_at LIMIT 500', n))
  let at = startMs + 2 + read
  const tx = mk(root, 'transaction', 1, at, total - read - 3, {})
  for (let i = 0; i < writes; i++) {
    const last = i === writes - 1
    mk(tx, 'UPDATE stock', 3, at + 0.3, wDur[i], dbAttrs('UPDATE', 'stock', 'UPDATE stock SET quantity = $2, synced_at = now() WHERE sku = $1 AND warehouse_id = $3', 1), last ? fail : undefined)
    at += wDur[i] + 0.5
    if (last && fail) logs.push(log(s, at, 'ERROR', `stock sync failed: ${fail.message}`, { 'error.type': fail.type, job: 'stock-sync' }, { traceId, spanId: tx }))
  }
  logs.push(log(s, startMs + total, fail ? 'WARN' : 'INFO', `stock sync: ${fail ? 0 : n} skus updated`, { job: 'stock-sync', 'job.duration_ms': Math.round(total) }, { traceId, spanId: root }))
  return { spans, logs }
}

/** A queue batch: a CONSUMER root with `messaging.*`, a read and an outgoing HTTP call per message. */
function queueTrace(startMs: number): { spans: Span[]; logs: Log[] } {
  const traceId = hex(16)
  const spans: Span[] = []
  const logs: Log[] = []
  const s: Service = 'email-worker'
  const mk = (parent: string | undefined, name: string, kind: number, t0: number, dur: number, a: Record<string, string | number | boolean | undefined>) => {
    const id = hex(8)
    spans.push({ _service: s, traceId, spanId: id, ...(parent ? { parentSpanId: parent } : {}), name, kind, startTimeUnixNano: nanos(t0), endTimeUnixNano: nanos(t0 + dur), attributes: attrs(a), status: { code: 0 } })
    return id
  }
  const msgs = 1 + Math.floor(rnd() * 3)
  let at = startMs + 1
  const children: [string, number, number, Record<string, string | number | boolean | undefined>][] = []
  for (let i = 0; i < msgs; i++) {
    const [op, table, text, rows] = QUERIES['email-worker'][0]
    const d1 = latency(4)
    children.push([`${op} ${table}`, 3, d1, dbAttrs(op, table, text, rows())])
    const d2 = latency(120)
    children.push(['POST', 3, d2, { 'http.request.method': 'POST', 'url.full': 'https://mail.example.net/v1/send', 'server.address': 'mail.example.net', 'http.response.status_code': 202 }])
  }
  const total = children.reduce((a, c) => a + c[2] + 0.5, 0) + 2
  const root = mk(undefined, 'queue emails', 5, startMs, total, { 'messaging.system': 'queue', 'messaging.destination.name': 'emails', 'messaging.batch.message_count': msgs, 'messaging.operation.type': 'process' })
  for (const [name, kind, d, a] of children) {
    mk(root, name, kind, at, d, a)
    at += d + 0.5
  }
  logs.push(log(s, startMs + total, 'INFO', `sent ${msgs} email${msgs === 1 ? '' : 's'}`, { 'messaging.destination.name': 'emails' }, { traceId, spanId: root }))
  return { spans, logs }
}

/** Statements one after another under a root: [table, query text, ms, rows]. */
type Step = [string, string, number, number]
function stepsTrace(s: Service, name: string, kind: number, a: Record<string, string | number>, startMs: number, steps: Step[]): { spans: Span[]; logs: Log[] } {
  const traceId = hex(16)
  const root = hex(8)
  const spans: Span[] = []
  let at = startMs + 1
  for (const [table, text, ms, rows] of steps) {
    const op = text.split(' ')[0]
    spans.push({
      _service: s, traceId, spanId: hex(8), parentSpanId: root, name: `${op} ${table}`, kind: 3,
      startTimeUnixNano: nanos(at), endTimeUnixNano: nanos(at + ms), attributes: attrs(dbAttrs(op, table, text, rows)), status: { code: 0 },
    })
    at += ms + 0.3
  }
  spans.unshift({ _service: s, traceId, spanId: root, name, kind, startTimeUnixNano: nanos(startMs), endTimeUnixNano: nanos(at + 1), attributes: attrs(a), status: { code: kind === 2 ? 1 : 0 } })
  return { spans, logs: [log(s, at, 'INFO', `${name} done`, { duration_ms: Math.round(at - startMs) }, { traceId, spanId: root })] }
}
const get = (route: string) => ({ 'http.request.method': 'GET', 'http.route': route, 'url.path': route, 'http.response.status_code': 200 })

/**
 * Work whose database use is worth a look, for the Database page: a query per order, a report without an index, an
 * export that reads everything, and a job that wakes the database up. (Requests' session lookups are the busy
 * statement, the stock sync's updates the failing one.)
 */
const DB_PATTERNS = [
  (ms: number) => {
    const n = 12 + Math.floor(rnd() * 30)
    const lines = Array.from({ length: n }, (): Step => ['order_lines', 'SELECT id, sku, quantity, price_cents FROM order_lines WHERE order_id = $1 ORDER BY id', latency(3), 1 + Math.floor(rnd() * 6)])
    return stepsTrace('checkout', 'GET /api/orders', 2, get('/api/orders'), ms, [['orders', 'SELECT id, status, total_cents, created_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', latency(6), n], ...lines])
  },
  (ms: number) =>
    stepsTrace('checkout', 'GET /reports/sales', 2, get('/reports/sales'), ms, [
      ['report_filters', 'SELECT id, name, criteria FROM report_filters WHERE owner_id = $1', latency(3), 4],
      ['orders', "SELECT date_trunc('day', o.created_at) AS day, p.category, sum(l.quantity * l.price_cents) AS revenue FROM orders o JOIN order_lines l ON l.order_id = o.id JOIN products p ON p.sku = l.sku WHERE o.status = 'paid' AND o.created_at BETWEEN $1 AND $2 AND lower(p.name) LIKE $3 GROUP BY 1, 2 ORDER BY 1 DESC", 500 + latency(500), 30],
    ]),
  (ms: number) =>
    stepsTrace('email-worker', 'queue exports', 5, { 'messaging.system': 'queue', 'messaging.destination.name': 'exports', 'messaging.batch.message_count': 1, 'messaging.operation.type': 'process' }, ms, [
      ['exports', 'SELECT id, user_id, format FROM exports WHERE id = $1', latency(3), 1],
      ['order_events', 'SELECT * FROM order_events WHERE account_id = $1 ORDER BY created_at', latency(180), 1500 + Math.floor(rnd() * 6000)],
      ['exports', 'UPDATE exports SET finished_at = now(), row_count = $2 WHERE id = $1', latency(4), 1],
    ]),
  (ms: number) => {
    const settings = (d: number): Step => ['job_settings', 'SELECT key, value FROM job_settings WHERE job = $1', d, 6]
    return stepsTrace('payments', 'cron 0 * * * *', 1, { 'faas.trigger': 'timer', 'faas.cron': '0 * * * *', job: 'settle-charges' }, ms, [
      settings(rnd() < 0.8 ? 1200 + latency(1500) : latency(8)), // the first query waits for the database to wake up
      ['charges', "SELECT id, order_id, amount_cents FROM charges WHERE status = 'captured' AND settled_at IS NULL LIMIT 200", latency(15), Math.floor(rnd() * 200)],
      settings(latency(8)),
    ])
  },
]

/** One model call: what it ran as, on which model, its tokens as the provider reports them. */
type Call = { op?: string; kind?: number; provider: string; model: string; answeredBy?: string; ms: number; usage?: Record<string, number>; finish?: string | string[]; error?: string; agent?: string; inside?: Call }
const callAttrs = (c: Call) => ({
  'gen_ai.operation.name': c.op ?? 'chat',
  'gen_ai.provider.name': c.provider,
  'gen_ai.request.model': c.model,
  'gen_ai.response.model': c.error ? undefined : (c.answeredBy ?? c.model),
  'gen_ai.response.finish_reasons': c.finish,
  'gen_ai.agent.name': c.agent,
  'error.type': c.error,
  ...Object.fromEntries(Object.entries(c.usage ?? {}).map(([k, v]) => [`gen_ai.usage.${k}`, v])),
})
const upTo = (n: number, from = 0) => from + Math.floor(rnd() * n)

/** Calls one after another under a root; `tool` spans and an agent wrapper hold some of them. `inside`: recorded twice, one in the other. */
function llmTrace(s: Service, name: string, kind: number, a: Record<string, string | number>, startMs: number, steps: (Call | { tool: string; ms: number })[], agent?: string): { spans: Span[]; logs: Log[] } {
  const traceId = hex(16)
  const spans: Span[] = []
  const add = (parent: string | undefined, name: string, kind: number, t0: number, t1: number, a: Attr[], error?: string) => {
    const spanId = hex(8)
    spans.push({ _service: s, traceId, spanId, ...(parent && { parentSpanId: parent }), name, kind, startTimeUnixNano: nanos(t0), endTimeUnixNano: nanos(t1), attributes: a, status: error ? { code: 2, message: error } : { code: 0 } })
    return spanId
  }
  const end = startMs + steps.reduce((n, x) => n + x.ms + 1, 4)
  const root = add(undefined, name, kind, startMs, end, attrs(a))
  const parent = agent ? add(root, `invoke_agent ${agent}`, 1, startMs + 0.5, end - 0.5, attrs({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': agent, 'gen_ai.request.model': (steps.find((x) => 'model' in x) as Call).model })) : root
  let at = startMs + 1
  const call = (under: string, c: Call, t0: number) => {
    const id = add(under, `${c.op ?? 'chat'} ${c.model}`, c.kind ?? 3, t0, t0 + c.ms, attrs(callAttrs(c)), c.error)
    if (c.inside) call(id, c.inside, t0 + 0.2)
  }
  for (const x of steps) {
    if ('tool' in x) add(parent, `execute_tool ${x.tool}`, 1, at, at + x.ms, attrs({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': x.tool }))
    else call(parent, x, at)
    at += x.ms + 1
  }
  return { spans, logs: [log(s, end, 'INFO', `${name} done`, { duration_ms: Math.round(end - startMs) }, { traceId, spanId: root })] }
}

/**
 * Model calls for the AI page (the recommender's, on a model with no price, are in `trace`): an agent whose prompt is
 * mostly cached (input tokens without the cached ones), a search with embeddings and a reranker, a summary job (input
 * tokens with the cached ones) that hits its token limit, and a classifier that is rate limited now and then.
 */
const LLM_PATTERNS = [
  (ms: number) => {
    const model = 'claude-opus-5-6'
    const cached = upTo(12_000, 18_000)
    const turn = (first: boolean): Call => ({
      provider: 'anthropic', model, ms: latency(3500), finish: [first ? 'tool_use' : 'end_turn'], agent: 'support',
      usage: { input_tokens: upTo(400, 2), output_tokens: upTo(600, 80), 'cache_read.input_tokens': cached, 'cache_creation.input_tokens': first ? upTo(3000) : 0 },
    })
    return llmTrace('checkout', 'POST /api/support/messages', 2, { 'http.request.method': 'POST', 'http.route': '/api/support/messages', 'http.response.status_code': 200 }, ms, [turn(true), { tool: 'find_order', ms: latency(60) }, turn(false)], 'support')
  },
  (ms: number) => {
    const embed: Call = { op: 'embeddings', provider: 'workers_ai', model: '@cf/baai/bge-m3', ms: latency(45), usage: { input_tokens: upTo(40, 5) } }
    return llmTrace('recommender', 'GET /api/search', 2, get('/api/search'), ms, [
      { ...embed, ms: embed.ms + 1, ...(rnd() < 0.3 && { inside: embed }) }, // both the SDK and the gateway record it
      { op: 'retrieval', kind: 1, provider: 'cloudflare.workers_ai', model: '@cf/baai/bge-reranker-base', ms: latency(80), usage: { input_tokens: upTo(3000, 500) } },
    ])
  },
  (ms: number) => {
    const output = rnd() < 0.3 ? 1024 : upTo(900, 60)
    const cached = rnd() < 0.7 ? 4096 : 0
    return llmTrace('email-worker', 'cron 0 6 * * *', 1, { 'faas.trigger': 'timer', 'faas.cron': '0 6 * * *', job: 'order-digest' }, ms, [
      { provider: 'openai', model: 'gpt-6.3-astra', answeredBy: 'gpt-6.3-astra-2026-12-01', ms: latency(6000), finish: [output === 1024 ? 'length' : 'stop'], usage: { input_tokens: cached + upTo(3000, 200), output_tokens: output, 'cache_read.input_tokens': cached } },
    ])
  },
  (ms: number) => {
    const failed = rnd() < 0.15
    return llmTrace('email-worker', 'queue tickets', 5, { 'messaging.system': 'queue', 'messaging.destination.name': 'tickets', 'messaging.batch.message_count': 1, 'messaging.operation.type': 'process' }, ms, [
      { provider: 'anthropic', model: 'claude-haiku-5-5', ms: latency(700), ...(failed ? { error: 'rate_limit_error' } : { finish: ['end_turn'], usage: { input_tokens: upTo(900, 100), output_tokens: upTo(30, 4) } }) },
    ])
  },
]

/** One invocation of any kind: mostly requests, some cron ticks, queue batches, database-heavy work and model calls. */
const anyTrace = (ms: number) => {
  const x = rnd()
  if (x > 0.79 && x <= 0.84) return pick(LLM_PATTERNS)(ms)
  return x > 0.84 ? DB_PATTERNS[Math.min(3, Math.floor((x - 0.84) * 25))](ms) : x < 0.07 ? cronTrace(ms) : x < 0.14 ? queueTrace(ms) : trace(ms)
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
    const tr = anyTrace(ms)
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
      const tr = anyTrace(now - 2000 + rnd() * 1000)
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
