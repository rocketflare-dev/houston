// Parity check (not a unit test): runs the tail matcher's fixtures (shared/query/match.fixtures.ts) through Basin SQL
// itself and compares the answers with the fixture and with the matcher. Each fixture's compiled conditions are
// evaluated on literals (the row's values put in place of its columns), so no rows need ingesting; Basin wants a
// table in every query, so they read one row of logs_v1.
//
//   node --experimental-strip-types scripts/match-parity.ts [--show-sql]
//
// Settings from the shell or .dev.vars: CF_ACCOUNT_ID, BASIN_SQL_TOKEN, BASIN_BUCKET (default houston-dev),
// BASIN_NAMESPACE (default houston). logs_v1 must hold at least one row.
import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { querySchema, STREAM } from '../shared/query/ast.ts'
import { compileMatcher } from '../shared/query/match.ts'
import { FIXTURES, type MatchFixture } from '../shared/query/match.fixtures.ts'
import { filterClauses, ident, str } from '../worker/lib/query/compile.ts'

const root = new URL('..', import.meta.url).pathname
const { values: args } = parseArgs({ options: { 'show-sql': { type: 'boolean', default: false } } })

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

async function sql(query: string): Promise<{ rows: Record<string, unknown>[]; error?: string }> {
  const res = await fetch(`https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  const j = (await res.json().catch(() => null)) as { success?: boolean; result?: { rows: Record<string, unknown>[] }; errors?: { message: string }[] } | null
  return j?.success && j.result ? { rows: j.result.rows } : { rows: [], error: j?.errors?.map((e) => e.message).join('; ') ?? `HTTP ${res.status}` }
}

const SQL_TYPE = { string: 'VARCHAR', bool: 'BOOLEAN', int32: 'INT', int64: 'BIGINT', float32: 'FLOAT', float64: 'DOUBLE', timestamp: 'TIMESTAMP', json: 'VARCHAR' } as const

/** A column's value in the row as a typed SQL literal (absent: a typed NULL). */
function literal(f: MatchFixture, column: string): string {
  const field = STREAM[f.signal].schema.fields.find((x) => x.name === column)
  if (!field) throw new Error(`no column ${column}`)
  const v = f.row[column]
  const t = SQL_TYPE[field.type]
  if (v === undefined || v === null) return `CAST(NULL AS ${t})`
  if (field.type === 'json') return str(JSON.stringify(v))
  if (field.type === 'timestamp') return `TIMESTAMP ${str(String(v))}`
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  if (typeof v === 'number') return `CAST(${v} AS ${t})`
  return str(String(v))
}

/** The fixture's conditions with every quoted identifier replaced by the row's value; string literals left alone. */
function condition(f: MatchFixture): string {
  const q = querySchema.parse({ signal: f.signal, timeRange: { last: '5m' }, filters: f.filters ?? [], ...(f.search !== undefined && { search: f.search }) })
  const clauses = filterClauses(q)
  if (!clauses.length) return 'TRUE'
  return clauses
    .map((c) => '(' + c.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (tok) => (tok.startsWith('"') ? literal(f, tok.slice(1, -1).replace(/""/g, '"')) : tok)) + ')')
    .join(' AND ')
}

const from = `FROM ${ident(namespace)}.${ident(STREAM.logs.name)} LIMIT 1`
const CHUNK = 20
let bad = 0
for (let i = 0; i < FIXTURES.length; i += CHUNK) {
  const list = FIXTURES.slice(i, i + CHUNK)
  const select = list.map((f, j) => `COALESCE(${condition(f)}, FALSE) AS ${ident('f' + (i + j))}`).join(',\n  ')
  const query = `SELECT ${select}\n${from}`
  if (args['show-sql']) console.log(query + '\n')
  const r = await sql(query)
  if (r.error || !r.rows[0]) {
    console.error(`query failed: ${r.error ?? 'no rows (is logs_v1 empty?)'}`)
    process.exit(1)
  }
  list.forEach((f, j) => {
    const basin = r.rows[0]['f' + (i + j)] === true
    const q = querySchema.parse({ signal: f.signal, timeRange: { last: '5m' }, filters: f.filters ?? [], ...(f.search !== undefined && { search: f.search }) })
    const matcher = compileMatcher(q)(f.row)
    const ok = basin === f.match && matcher === f.match
    if (!ok) bad++
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${f.name}${ok ? '' : `  (expected ${f.match}, Basin ${basin}, matcher ${matcher})`}`)
  })
}
console.log(`\n${FIXTURES.length - bad} of ${FIXTURES.length} agree`)
process.exit(bad ? 1 : 0)
