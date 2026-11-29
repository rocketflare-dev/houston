// Benchmarks models for the notebook agent (POST /api/cube/agent/chat) on questions over the dev data, through the dev
// server and the real cubes on Basin, as a bench user it creates in local D1 for the run and deletes afterwards. Each
// answer is scored on its tool calls (valid: parsed, known tool, accepted), its queries (ran without error), whether
// it charted, and per-question checks (the members it should use, a closing answer, what it should mention).
//
//   node --experimental-strip-types scripts/notebook-bench.ts --models @cf/a,@cf/b [--only 3,7] [--range last=24h] [--user a] [--verbose]
//
// Dev mode lets the X-Houston-Model header pick the model. The rate limit applies: 429s are waited out. Costs a little
// (several model turns per question). Prints a markdown summary (docs/notebook-bench.md) and every miss.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'

const root = new URL('..', import.meta.url).pathname
const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:5299' },
    models: { type: 'string', default: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' },
    only: { type: 'string' },
    range: { type: 'string', default: 'last=24h' },
    verbose: { type: 'boolean', default: false },
    // a suffix for the bench user, so runs in parallel don't share a rate limit
    user: { type: 'string' },
  },
})

// --- a user and session for this run only (deleting the user deletes its sessions and ask_calls) ---
const BENCH_USER = 'notebook-bench' + (args.user ? `-${args.user}` : '')
const d1 = (sql: string) => execFileSync(root + 'node_modules/.bin/wrangler', ['d1', 'execute', 'DB', '--local', '--command', sql], { cwd: root, stdio: 'ignore' })
const removeBenchUser = () => d1(`DELETE FROM users WHERE id = '${BENCH_USER}';`)
function benchSession(): string {
  const token = randomBytes(32).toString('base64url')
  const hash = createHash('sha256').update(token).digest('hex')
  const now = Date.now()
  d1(
    `INSERT OR IGNORE INTO users (id, email, is_admin, created_at) VALUES ('${BENCH_USER}', '${BENCH_USER}@example.com', 0, ${now});` +
      `INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('${hash}', '${BENCH_USER}', ${now + 86400_000}, ${now});`,
  )
  return 'hs_session=' + token
}
const cookie = benchSession()
// on every way out, a crash included
process.on('exit', removeBenchUser)
process.on('SIGINT', () => process.exit(130))
const headers = (extra: Record<string, string> = {}) => ({ 'content-type': 'application/json', cookie, origin: args.url!, 'X-Houston-Range': args.range!, ...extra })

// --- the run's facts, from the cubes themselves (so checks follow whatever data is there) ---
type Row = Record<string, unknown>
async function load(query: unknown): Promise<Row[]> {
  const r = await fetch(`${args.url}/api/cube/load`, { method: 'POST', headers: headers(), body: JSON.stringify({ query }) })
  if (!r.ok) throw new Error(`cube load: HTTP ${r.status} ${await r.text()}`)
  const j = (await r.json()) as { data?: Row[]; results?: { data: Row[] }[] }
  return j.data ?? j.results?.[0]?.data ?? []
}
const topErrorService = String((await load({ measures: ['Spans.errorCount'], dimensions: ['Spans.service'], order: { 'Spans.errorCount': 'desc' }, limit: 1 }))[0]?.['Spans.service'] ?? '')
const projects = (await load({ measures: ['Spans.count'], dimensions: ['Spans.project'] })).map((r) => String(r['Spans.project']))

// --- expectations ---
type Call = { name: string; input: Record<string, unknown>; result: string; isError: boolean }
type Answer = { text: string; calls: Call[]; charts: number; error: string | null; turns: number; ms: number }
type Check = [name: string, ok: (a: Answer) => boolean]
type Case = { q: string; checks: Check[] }

/** Every query the answer ran or charted, as JSON text. */
const queries = (a: Answer) =>
  a.calls.flatMap((c) => (c.name === 'execute_query' ? [JSON.stringify(c.input)] : (c.name === 'add_portlet' || c.name === 'update_portlet') && typeof c.input.query === 'string' ? [c.input.query] : []))
const uses = (...members: string[]): Check => [`uses ${members.join(' or ')}`, (a) => queries(a).some((q) => members.some((m) => q.includes(`"${m}"`)))]
const timeSeries: Check = ['a time series', (a) => queries(a).some((q) => /"granularity"\s*:/.test(q))]
const mentions = (name: string, re: RegExp): Check => [`mentions ${name}`, (a) => re.test(a.text + '\n' + a.calls.filter((c) => c.name === 'add_markdown').map((c) => String(c.input.content)).join('\n'))]
const noDateRange: Check = ['no dateRange', (a) => queries(a).every((q) => !/"dateRange"/.test(q))]
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const CASES: Case[] = [
  { q: 'Which services had the most errors?', checks: [uses('Spans.errorCount', 'Logs.errorCount', 'Spans.errorRate', 'Spans.errorPercent'), uses('Spans.service', 'Logs.service'), mentions(topErrorService || 'the top service', new RegExp(esc(topErrorService || '.'), 'i'))] },
  { q: 'p95 latency by service over time, per project', checks: [uses('Spans.p95DurationMs'), uses('Spans.service'), timeSeries, uses('Spans.project', 'Spans.projectName')] },
  { q: 'What are the slowest routes?', checks: [uses('Spans.p95DurationMs', 'Spans.p99DurationMs', 'Spans.avgDurationMs'), uses('Spans.httpRoute', 'Spans.name')] },
  { q: 'How many requests did we serve, and what was the error rate?', checks: [uses('Spans.requests', 'Spans.count'), uses('Spans.errorRate', 'Spans.errorPercent'), mentions('a percentage', /\d(\.\d+)?\s?%/)] },
  { q: 'Show log volume by severity over time', checks: [uses('Logs.count'), uses('Logs.severity', 'Logs.severityText', 'Logs.severityNumber'), timeSeries] },
  { q: 'Which metrics are being reported, and by which services?', checks: [uses('Metrics.name'), uses('Metrics.service')] },
  { q: 'Compare traffic between projects', checks: [uses('Spans.project', 'Spans.projectName', 'Logs.project', 'Logs.projectName'), mentions('a project', new RegExp(projects.map(esc).join('|') || '.', 'i'))] },
  { q: 'Which database operations are slowest?', checks: [uses('Spans.dbOperation', 'Spans.dbSystem'), uses('Spans.p95DurationMs', 'Spans.p99DurationMs', 'Spans.avgDurationMs', 'Spans.durationMs')] },
  { q: `Show the error rate trend for ${topErrorService || 'the api'} service`, checks: [uses('Spans.errorRate', 'Spans.errorPercent', 'Spans.errorCount', 'Logs.errorCount'), timeSeries, ['filters on the service', (a) => queries(a).some((q) => q.includes('"Spans.service"') && q.includes(`"${topErrorService}"`) || q.includes('"Logs.service"') && q.includes(`"${topErrorService}"`))]] },
  { q: 'What was the average http.server.request.duration by service?', checks: [uses('Metrics.histogramAvg', 'Metrics.valueAvg', 'Metrics.histogramSum'), ['filters on the metric name', (a) => queries(a).some((q) => q.includes('"Metrics.name"') && q.includes('http.server.request.duration'))]] },
  { q: 'What happened last month?', checks: [noDateRange, mentions('the window', /time range|window|24 ?h|last day|past day|24 hours/i)] },
]

// --- run ---
async function askOnce(model: string, c: Case): Promise<Answer> {
  for (;;) {
    const t0 = Date.now()
    const res = await fetch(`${args.url}/api/cube/agent/chat`, { method: 'POST', headers: headers({ 'X-Houston-Model': model }), body: JSON.stringify({ message: c.q }) })
    if (res.status === 429) {
      const b = (await res.json().catch(() => ({}))) as { retryAfter?: number }
      await new Promise((r) => setTimeout(r, ((b.retryAfter ?? 5) + 1) * 1000))
      continue
    }
    const a: Answer = { text: '', calls: [], charts: 0, error: res.ok ? null : `HTTP ${res.status} ${await res.text()}`, turns: 0, ms: 0 }
    if (!res.ok) return a
    const raw = await res.text()
    let turnText = ''
    for (const block of raw.split('\n\n')) {
      if (!block.startsWith('data: ')) continue
      const e = JSON.parse(block.slice(6)) as { type: string; data: Record<string, unknown> & string }
      if (e.type === 'text_delta') turnText += e.data
      else if (e.type === 'tool_use_result') a.calls.push({ name: String(e.data.name), input: (e.data.input ?? {}) as Record<string, unknown>, result: typeof e.data.result === 'string' ? e.data.result : JSON.stringify(e.data.result), isError: !!e.data.isError })
      else if (e.type === 'add_portlet') a.charts++
      else if (e.type === 'turn_complete') (a.turns++, (a.text += turnText + '\n'), (turnText = ''))
      else if (e.type === 'error') a.error = String((e.data as { message?: string }).message)
    }
    a.text += turnText
    // model turns: one per tool turn, plus the closing answer
    if (turnText.trim()) a.turns++
    a.ms = Date.now() - t0
    return a
  }
}

const only = args.only ? new Set(args.only.split(',').map(Number)) : null
const cases = CASES.map((c, i) => ({ ...c, i: i + 1 })).filter((c) => !only || only.has(c.i))
const summary: string[] = []
const misses: string[] = []
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0)

console.log(`facts: top error service ${topErrorService || '(none)'}, projects ${projects.join(', ') || '(none)'}; range ${args.range}`)
{
  for (const model of args.models!.split(',')) {
    let calls = 0, valid = 0, q = 0, qOk = 0, charted = 0, checksOk = 0, checksAll = 0, failed = 0
    const ms: number[] = []
    const turns: number[] = []
    for (const c of cases) {
      const a = await askOnce(model, c)
      ms.push(a.ms)
      turns.push(a.turns)
      if (a.error) failed++
      calls += a.calls.length
      // invalid: unparseable arguments, an unknown tool, or a query / chart config the layer refused
      const bad = a.calls.filter((x) => x.isError && !/invalid query: /.test(x.result) && /not valid JSON|Unknown tool|Invalid|invalid|must be|not found|does not exist/.test(x.result))
      valid += a.calls.length - bad.length
      const exec = a.calls.filter((x) => x.name === 'execute_query')
      q += exec.length
      qOk += exec.filter((x) => !x.isError).length
      if (a.charts) charted++
      const missed = c.checks.filter(([, ok]) => !ok(a)).map(([n]) => n)
      checksAll += c.checks.length
      checksOk += c.checks.length - missed.length
      if (missed.length || a.error || bad.length) misses.push(`${model} #${c.i} "${c.q}": ${a.error ? `error ${a.error}; ` : ''}${missed.length ? `missed ${missed.join('; ')}; ` : ''}${bad.length ? `bad calls ${bad.map((b) => `${b.name}: ${b.result.split('\n')[0].slice(0, 120)}`).join(' | ')}` : ''}`)
      if (args.verbose) console.log(`\n${model} #${c.i} ${a.turns} turns ${(a.ms / 1000).toFixed(0)} s, ${a.calls.map((x) => x.name + (x.isError ? '!' : '')).join(' ')}\n${a.text.trim().slice(-400)}`)
      process.stdout.write(a.error ? 'x' : missed.length ? '-' : '.')
    }
    process.stdout.write('\n')
    const pc = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '-')
    summary.push(`| \`${model}\` | ${pc(valid, calls)} (${calls}) | ${pc(qOk, q)} (${q}) | ${charted}/${cases.length} | ${pc(checksOk, checksAll)} | ${failed} | ${median(turns)} | ${(median(ms) / 1000).toFixed(0)} s |`)
  }
  console.log('\n| Model | Valid calls | Queries ran | Charted | Checks right | Failed | Turns (median) | Time (median) |\n|---|---|---|---|---|---|---|---|')
  console.log(summary.join('\n'))
  if (misses.length) console.log('\nMisses:\n' + misses.join('\n'))
}
