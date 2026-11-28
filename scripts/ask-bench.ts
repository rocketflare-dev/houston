// Benchmarks models for POST /api/query/ask on questions over the seeded demo data (scripts/seed.ts), scored
// automatically against an expected query shape (or, for off-topic questions, a refusal). Runs against a dev server
// (the AI binding is remote in dev), as a bench user it creates in local D1 for the run and deletes afterwards.
//
//   node --experimental-strip-types scripts/ask-bench.ts --models @cf/a,@cf/b [--only 3,7] [--runs 1] [--verbose]
//
// Dev mode lets the request pick the model (`model` in the body). The rate limit applies: 429s are waited out.
// Prints a markdown summary (docs/ask-bench.md) and every miss.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { durationMs, type Filter, type QueryInput } from '../shared/query/ast.ts'

const root = new URL('..', import.meta.url).pathname
const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:5299' },
    project: { type: 'string', default: 'demo' },
    models: { type: 'string', default: '@cf/mistralai/mistral-small-3.1-24b-instruct' },
    only: { type: 'string' },
    runs: { type: 'string', default: '1' },
    verbose: { type: 'boolean', default: false },
  },
})

// --- a user and session for this run only (deleting the user deletes its sessions and ask_calls) ---
const BENCH_USER = 'ask-bench'
const d1 = (sql: string) => execFileSync(root + 'node_modules/.bin/wrangler', ['d1', 'execute', 'DB', '--local', '--command', sql], { cwd: root, stdio: 'ignore' })
const removeBenchUser = () => d1(`DELETE FROM users WHERE id = '${BENCH_USER}';`)
function benchSession(): string {
  const token = randomBytes(32).toString('base64url')
  const hash = createHash('sha256').update(token).digest('hex')
  const now = Date.now()
  d1(
    `INSERT OR IGNORE INTO users (id, email, is_admin, created_at) VALUES ('${BENCH_USER}', 'ask-bench@example.com', 0, ${now});` +
      `INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('${hash}', '${BENCH_USER}', ${now + 86400_000}, ${now});`,
  )
  return 'hs_session=' + token
}
const cookie = benchSession()
process.on('SIGINT', () => {
  removeBenchUser()
  process.exit(130)
})

// --- expectations ---
type Q = Omit<QueryInput, 'limit'>
type Check = [name: string, ok: (q: Q) => boolean]
/** `refuse`: off-topic, the right answer is a 422 with the model's reason. */
type Case = { q: string; current?: QueryInput; checks: Check[]; refuse?: boolean }

const TZ = 'America/New_York'
const NOW = Date.now()
const filters = (q: Q): Filter[] => q.filters ?? []
const has = (pred: (f: Filter) => boolean) => (q: Q) => filters(q).some(pred)
const eqv = (field: string, value: string | number) => has((f) => f.field === field && ((f.op === 'eq' && f.value === value) || (f.op === 'in' && Array.isArray(f.value) && f.value.length === 1 && f.value[0] === value)))
const ERR_SEV = has((f) => (f.field === 'severity' && ((f.op === 'eq' && f.value === 'ERROR') || (f.op === 'in' && Array.isArray(f.value) && f.value.includes('ERROR')))) || (f.field === 'severity_number' && (f.op === 'gte' || f.op === 'gt') && Number(f.value) >= 16 && Number(f.value) <= 17))
const ERR_STATUS = eqv('status', 'ERROR')
const signal = (s: 'logs' | 'spans'): Check => ['signal ' + s, (q) => q.signal === s]
const noAgg: Check = ['no agg', (q) => !q.agg]
const agg = (fn: string, field?: string): Check => [`agg ${fn}${field ? ' ' + field : ''}`, (q) => q.agg?.fn === fn && (field ? q.agg.field === field : !q.agg.field)]
const by = (...g: string[]): Check => [`by ${g.join(',')}`, (q) => JSON.stringify([...(q.groupBy ?? [])].sort()) === JSON.stringify([...g].sort())]
const last = (d: string): Check => [`last ${d}`, (q) => 'last' in q.timeRange && durationMs(q.timeRange.last) === durationMs(d)]
const f = (name: string, pred: (q: Q) => boolean): Check => [name, pred]
const nFilters = (n: number): Check => [`${n} filters`, (q) => filters(q).length === n]
const status5xx = has((f) => f.field === 'http_status' && ((f.op === 'gte' && f.value === 500) || (f.op === 'gt' && f.value === 499)))
const durGt = (ns: number) => has((f) => f.field === 'duration_ns' && (f.op === 'gt' || f.op === 'gte') && f.value === ns)

/** Local midnight `days` ago in TZ, as epoch ms. */
function localMidnight(daysAgo: number, hour = 0): number {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(NOW - daysAgo * 86400_000))
  const guess = Date.parse(`${ymd}T${String(hour).padStart(2, '0')}:00:00Z`)
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(guess)).map((x) => [x.type, x.value]))
  const off = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - guess
  return guess - off
}
const near = (a: number, b: number, tol = 5 * 60_000) => Math.abs(a - b) <= tol
// "since …" may end now or later (the end of the day): either covers now
const abs = (name: string, from: number, to: number | 'now'): Check => [name, (q) => 'from' in q.timeRange && near(q.timeRange.from, from) && (to === 'now' ? q.timeRange.to >= NOW - 15 * 60_000 : near(q.timeRange.to, to))]

const CASES: Case[] = [
  { q: 'errors in the last hour', checks: [signal('logs'), f('error severity', ERR_SEV), last('1h'), noAgg] },
  { q: 'show me error logs from payments in the last 30 minutes', checks: [signal('logs'), f('service payments', eqv('service', 'payments')), f('error severity', ERR_SEV), last('30m'), noAgg] },
  { q: 'warnings from the email worker', checks: [signal('logs'), f('service email-worker', eqv('service', 'email-worker')), f('severity WARN', eqv('severity', 'WARN')), noAgg] },
  { q: "logs that say 'timed out'", checks: [signal('logs'), f('text timed out', (q) => /timed out/i.test(q.search ?? '') || has((f) => f.field === 'body' && f.op === 'contains' && /timed out/i.test(String(f.value)))(q)), noAgg] },
  { q: 'server errors on /api/checkout', checks: [f('route /api/checkout', eqv('http_route', '/api/checkout')), f('5xx', status5xx), noAgg] },
  { q: 'spans slower than 500ms', checks: [signal('spans'), f('duration > 500ms', durGt(500_000_000)), noAgg] },
  { q: 'p95 latency by service over the last 6 hours', checks: [signal('spans'), agg('p95', 'duration_ns'), by('service'), last('6h')] },
  // server spans are named "METHOD route", so the name is as good as the route
  { q: 'p99 duration of POST /api/checkout', checks: [signal('spans'), agg('p99', 'duration_ns'), f('route /api/checkout', (q) => eqv('http_route', '/api/checkout')(q) || eqv('name', 'POST /api/checkout')(q))] },
  { q: 'average request duration per route', checks: [signal('spans'), agg('avg', 'duration_ns'), by('http_route')] },
  { q: 'how many logs per service', checks: [signal('logs'), agg('count'), by('service'), nFilters(0)] },
  { q: 'count error logs by service in the last 24 hours', checks: [signal('logs'), agg('count'), by('service'), f('error severity', ERR_SEV), last('24h')] },
  { q: 'error rate by route', checks: [agg('error_ratio'), by('http_route')] },
  { q: 'how many 404s in the last day', checks: [f('status 404', eqv('http_status', 404)), agg('count'), last('1d')] },
  { q: 'requests that returned 502', checks: [f('status 502', eqv('http_status', 502)), noAgg] },
  { q: 'failed spans in inventory', checks: [signal('spans'), f('service inventory', eqv('service', 'inventory')), f('status ERROR', ERR_STATUS), noAgg] },
  { q: 'logs from host gw-1', checks: [signal('logs'), f('host gw-1', eqv('host', 'gw-1')), nFilters(1)] },
  { q: 'logs where error.type is TimeoutError', checks: [signal('logs'), f('attr.error.type', eqv('attr.error.type', 'TimeoutError'))] },
  { q: 'card declined errors', checks: [f('card declined', (q) => /card.?declined/i.test(q.search ?? '') || has((f) => (f.field === 'attr.error.type' && f.value === 'CardDeclined') || (f.field === 'body' && /card declined/i.test(String(f.value))) || (f.field === 'http_status' && f.value === 402))(q))] },
  { q: 'unique users signing in, by sign-in method', checks: [signal('logs'), agg('count_distinct', 'attr.user.id'), by('attr.method')] },
  { q: 'root spans from the frontend', checks: [signal('spans'), f('service frontend', eqv('service', 'frontend')), f('root', has((f) => f.field === 'parent_span_id' && f.op === 'exists' && f.value === false)), noAgg] },
  { q: 'logs since 9am today', checks: [signal('logs'), abs('from 9am local', localMidnight(0, 9), 'now'), nFilters(0)] },
  { q: 'errors yesterday', checks: [signal('logs'), f('error severity', ERR_SEV), abs('yesterday local', localMidnight(1), localMidnight(0))] },
  { q: 'GET requests to /api/products slower than 1 second', checks: [signal('spans'), f('GET', eqv('http_method', 'GET')), f('route /api/products', eqv('http_route', '/api/products')), f('duration > 1s', durGt(1_000_000_000))] },
  { q: 'max cart age in checkout logs', checks: [signal('logs'), agg('max', 'attr.cart.age_min'), f('service checkout', eqv('service', 'checkout'))] },
  { q: 'will it rain in Dublin tomorrow?', refuse: true, checks: [] },
  {
    q: 'only errors',
    current: { signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'service', op: 'eq', value: 'checkout' }] },
    checks: [signal('logs'), f('keeps service checkout', eqv('service', 'checkout')), f('error severity', ERR_SEV), last('1h')],
  },
  {
    q: 'break it down by route too',
    current: { signal: 'spans', timeRange: { last: '1h' }, filters: [], agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['service'] },
    checks: [signal('spans'), agg('p95', 'duration_ns'), by('service', 'http_route'), last('1h')],
  },
  {
    q: 'same but over the last 7 days, and leave out payments',
    current: { signal: 'logs', timeRange: { last: '15m' }, filters: [{ field: 'severity', op: 'in', value: ['ERROR', 'FATAL'] }] },
    checks: [signal('logs'), f('keeps error severity', ERR_SEV), f('not payments', has((f) => f.field === 'service' && ((f.op === 'neq' && f.value === 'payments') || (f.op === 'not_in' && Array.isArray(f.value) && f.value.includes('payments'))))), last('7d')],
  },
]

// --- run ---
type Res = { status: number; body: { query?: Q; explanation?: string; error?: string; message?: string; meta?: { ms: number; modelMs: number; repaired: boolean } }; ms: number }

async function askOnce(model: string, c: Case): Promise<Res> {
  for (;;) {
    const t0 = Date.now()
    const res = await fetch(`${args.url}/api/query/ask?project=${encodeURIComponent(args.project!)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: args.url! },
      body: JSON.stringify({ question: c.q, model, timeZone: TZ, ...(c.current ? { current: c.current } : { timeRange: { last: '15m' } }) }),
    })
    const body = (await res.json().catch(() => ({}))) as Res['body'] & { retryAfter?: number }
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, ((body.retryAfter ?? 5) + 1) * 1000))
      continue
    }
    return { status: res.status, body, ms: Date.now() - t0 }
  }
}

const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : 0)
const only = args.only ? new Set(args.only.split(',').map(Number)) : null
const cases = CASES.map((c, i) => ({ ...c, i: i + 1 })).filter((c) => !only || only.has(c.i))
const runs = Number(args.runs)
const summary: string[] = []
const misses: string[] = []

try {
  for (const model of args.models!.split(',')) {
    let valid = 0, exact = 0, repaired = 0, checksOk = 0, checksAll = 0, n = 0
    const lat: number[] = []
    for (let run = 0; run < runs; run++)
      for (const c of cases) {
        n++
        const r = await askOnce(model, c)
        if (c.refuse) {
          checksAll++
          const ok = r.status === 422 && r.body.error === 'unanswerable'
          if (r.status === 200 || ok) valid++
          if (ok) (exact++, checksOk++)
          else misses.push(`${model} #${c.i} "${c.q}": should refuse, got HTTP ${r.status} ${JSON.stringify(r.body.query ?? r.body.error)}`)
          if (args.verbose) console.log(`\n${model} #${c.i} ${r.status} ${r.body.message ?? ''}`)
          process.stdout.write(ok ? '.' : '-')
          continue
        }
        checksAll += c.checks.length
        if (r.status !== 200 || !r.body.query) {
          misses.push(`${model} #${c.i} "${c.q}": HTTP ${r.status} ${r.body.error ?? ''} ${r.body.message ?? ''}`)
          process.stdout.write('x')
          continue
        }
        valid++
        lat.push(r.body.meta?.modelMs ?? r.ms)
        if (r.body.meta?.repaired) repaired++
        const failed = c.checks.filter(([, ok]) => !ok(r.body.query!)).map(([name]) => name)
        checksOk += c.checks.length - failed.length
        if (!failed.length) exact++
        else misses.push(`${model} #${c.i} "${c.q}": missed ${failed.join('; ')}\n    got ${JSON.stringify(r.body.query)}`)
        if (args.verbose) console.log(`\n${model} #${c.i} ${JSON.stringify(r.body.query)} — ${r.body.explanation ?? ''}`)
        process.stdout.write(failed.length ? '-' : '.')
      }
    process.stdout.write('\n')
    summary.push(`| \`${model}\` | ${valid}/${n} | ${exact}/${n} | ${((100 * checksOk) / checksAll).toFixed(0)}% | ${repaired} | ${(pct(lat, 0.5) / 1000).toFixed(1)} s | ${(pct(lat, 0.95) / 1000).toFixed(1)} s |`)
  }

  console.log('\n| Model | Valid | All checks right | Checks right | Repaired | p50 | p95 |\n|---|---|---|---|---|---|---|')
  console.log(summary.join('\n'))
  if (misses.length) console.log('\nMisses:\n' + misses.join('\n'))
} finally {
  removeBenchUser()
}
