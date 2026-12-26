// Pruning check (not a unit test): compiles sample ASTs, runs EXPLAIN (free) against the dev tables, and prints the
// files and MB each plan reads next to the same query with only the project filter. The ts and __ingest_ts windows
// should plan fewer files than the project filter alone once a table has more than a few files.
//
//   node --experimental-strip-types scripts/explain.ts [--project <id>] [--show-sql]
//
// Settings from the shell or .dev.vars: CF_ACCOUNT_ID, BASIN_SQL_TOKEN, BASIN_BUCKET (default houston-dev),
// BASIN_NAMESPACE (default houston). --project defaults to the local "demo" project's id.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { querySchema, type QueryInput } from '../shared/query/ast.ts'
import { compileEvents, compileFacet, compileHistogram, compileQuery, compileTrace, compileTraceErrors } from '../worker/lib/query/compile.ts'
import { compileDbQueries, compileLlmUsage } from '../worker/lib/query/insights.ts'

const root = new URL('..', import.meta.url).pathname
const { values: args } = parseArgs({ options: { project: { type: 'string' }, 'show-sql': { type: 'boolean', default: false } } })

const file: Record<string, string> = {}
if (existsSync(root + '.dev.vars'))
  for (const line of readFileSync(root + '.dev.vars', 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) file[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
const setting = (k: string, d = '') => process.env[k] || file[k] || d
const account = setting('CF_ACCOUNT_ID')
const token = setting('BASIN_SQL_TOKEN')
if (!account || !token) throw new Error('set CF_ACCOUNT_ID and BASIN_SQL_TOKEN in the shell or .dev.vars')
const bucket = setting('BASIN_BUCKET', 'houston-dev')
const namespace = setting('BASIN_NAMESPACE', 'houston')

function demoProject(): string {
  const out = execFileSync(root + 'node_modules/.bin/wrangler', ['d1', 'execute', 'DB', '--local', '--json', '--command', "SELECT id FROM projects WHERE slug = 'demo'"], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const id = JSON.parse(out)[0]?.results?.[0]?.id
  if (!id) throw new Error('no local "demo" project: run scripts/seed.ts --setup')
  return id
}
const projectId = args.project || demoProject()

async function sql(query: string): Promise<{ rows: Record<string, unknown>[]; error?: string }> {
  const res = await fetch(`https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  const j = (await res.json().catch(() => null)) as { success?: boolean; result?: { rows: Record<string, unknown>[] }; errors?: { message: string }[] } | null
  return j?.success && j.result ? { rows: j.result.rows } : { rows: [], error: j?.errors?.map((e) => e.message).join('; ') ?? `HTTP ${res.status}` }
}

/** The `(N files, X MB)` parts of an EXPLAIN plan, summed. */
async function planned(query: string) {
  const r = await sql('EXPLAIN ' + query)
  if (r.error) return r.error
  const text = r.rows.map((x) => Object.values(x).join(' ')).join('\n')
  let files = 0
  let mb = 0
  for (const m of text.matchAll(/\((\d+) files?, ([\d.]+) ?([KMG]i?B|B)\)/g)) {
    files += Number(m[1])
    mb += Number(m[2]) * ({ B: 1 / 1e6, KB: 1e-3, KiB: 1e-3, MB: 1, MiB: 1, GB: 1e3, GiB: 1e3 }[m[3]] ?? 1)
  }
  // no DataSourceExec: every file was pruned
  return /DataSourceExec/.test(text) && !files ? text.slice(0, 200).replace(/\n/g, ' ') : `${files} files, ${mb.toFixed(1)} MB`
}

/** The same query with only the project filter: the baseline the windows should beat. */
const projectOnly = (q: string) => q.replace(/\n  AND "(ts|__ingest_ts)" [<>]=? TIMESTAMP '[^']+'/g, '')

const now = Date.now()
const samples: [string, string][] = []
const add = (name: string, input: QueryInput, kind: 'rows' | 'histogram' | 'facet' = 'rows') => {
  const q = querySchema.parse(input)
  const ctx = { projectId, now, namespace }
  samples.push([name, kind === 'rows' ? compileQuery(q, ctx).sql : kind === 'histogram' ? compileHistogram(q, ctx).sql : compileFacet(q, 'service', ctx).sql])
}
add('logs, last 15m', { signal: 'logs', timeRange: { last: '15m' } })
add('logs, last 1h, errors', { signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'severity_number', op: 'gte', value: 17 }] })
add('logs, 10 min window 40 min ago', { signal: 'logs', timeRange: { from: now - 50 * 60_000, to: now - 40 * 60_000 } })
add('logs, attr filter', { signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'attr.error.type', op: 'eq', value: 'TimeoutError' }] })
add('logs histogram by severity, 1h', { signal: 'logs', timeRange: { last: '1h' }, agg: { fn: 'count' }, groupBy: ['severity'] }, 'histogram')
add('spans p95 by service, 1h', { signal: 'spans', timeRange: { last: '1h' }, agg: { fn: 'p95', field: 'duration_ns' }, groupBy: ['service'] })
add('spans facet service, 15m', { signal: 'spans', timeRange: { last: '15m' } }, 'facet')
const tctx = { projectId, now, namespace }
const traceIds = Array.from({ length: 50 }, (_, i) => (i + 1).toString(16).padStart(32, '0'))
samples.push(['event names, 24 h', compileEvents({ from: now - 86400_000, to: now }, tctx).sql])
samples.push(['event names, 1 h', compileEvents({ from: now - 3600_000, to: now }, tctx).sql])
samples.push(['trace by id, ±1 h', compileTrace(traceIds[0], now - 30 * 60_000, tctx).sql])
samples.push(['trace by id, root 2 s', compileTrace(traceIds[0], now - 30 * 60_000, tctx, 2000).sql])
// the Traces page's errors lookup: the page's range (before) vs the listed roots' span (a page of recent roots)
samples.push(['trace errors, 24 h page range', compileTraceErrors(traceIds, { from: now - 86400_000, to: now }, tctx).sql])
samples.push(['trace errors, roots over 3 min', compileTraceErrors(traceIds, { from: now - 5 * 60_000, to: now - 2 * 60_000 }, tctx).sql])
// the Database page's five queries over one window, and the model calls' three
for (const [label, ms] of [['24 h', 86400_000], ['7 d', 7 * 86400_000]] as const) {
  const { bucketSeconds: _, ...db } = compileDbQueries({ from: now - ms, to: now }, { projectIds: [projectId], now, namespace })
  for (const [name, q] of Object.entries(db)) if (q) samples.push([`db ${name}, ${label}`, q])
  const { bucketSeconds: _s, ...llm } = compileLlmUsage({ from: now - ms, to: now }, { projectIds: [projectId], now, namespace })
  for (const [name, q] of Object.entries(llm)) samples.push([`llm ${name}, ${label}`, q])
}

console.log(`project ${projectId.slice(0, 8)}…, ${bucket}/${namespace}\n`)
console.log('query'.padEnd(36), 'compiled'.padEnd(22), 'project only')
const plans = await Promise.all(samples.map(([, q]) => Promise.all([planned(q), planned(projectOnly(q))])))
for (const [i, [name, q]] of samples.entries()) {
  if (args['show-sql']) console.log('\n' + q)
  const [a, b] = plans[i]
  console.log(name.padEnd(36), String(a).padEnd(22), b)
}
