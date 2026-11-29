// Creates what ingest writes to, idempotently: the R2 bucket, its Basin Catalog (with compaction), and per signal a
// stream (basin/<name>.schema.json), a catalog sink (table <namespace>.<name>) and a pipeline (basin/<name>.pipeline.sql).
// Anything that already exists is left alone; a stream whose schema differs from the file is an error (streams are
// immutable: bump the version instead). Prints the stream ids for wrangler.jsonc (or deploy.jsonc).
//
// Stream, sink and pipeline names are account-wide, so a second install in the same account (production next to dev)
// passes --prefix: --prefix houston_ makes houston_logs_v1, houston_logs_v1_sink and houston_logs_v1_pipeline. Table
// names don't take the prefix: tables belong to the bucket's catalog, and queries name them <namespace>.logs_v1.
//
//   node --experimental-strip-types scripts/basin-setup.ts --bucket <bucket> [--prefix houston_] [--namespace houston]
//     [--roll-interval 60] [--compaction-mb 128] [--dry-run]
//
// Wrangler must be logged in (or CLOUDFLARE_API_TOKEN set). BASIN_TOKEN (falls back to BASIN_SQL_TOKEN), from the shell
// or .dev.vars, is an account API token with R2 Storage Edit and Data Catalog Edit, used by the sinks and compaction.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const root = new URL('..', import.meta.url).pathname
const STREAMS = ['logs_v1', 'spans_v1', 'metrics_v1']

const { values: args } = parseArgs({
  options: {
    bucket: { type: 'string' },
    prefix: { type: 'string', default: '' },
    namespace: { type: 'string', default: 'houston' },
    'roll-interval': { type: 'string', default: '60' },
    'compaction-mb': { type: 'string', default: '128' },
    'dry-run': { type: 'boolean', default: false },
  },
})

function devVars(): Record<string, string> {
  const path = root + '.dev.vars'
  if (!existsSync(path)) return {}
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  return out
}
const vars = devVars()
const setting = (k: string) => process.env[k] || vars[k] || ''

const bucket = args.bucket || setting('BASIN_BUCKET')
if (!bucket) throw new Error('pass --bucket (or set BASIN_BUCKET)')
const token = setting('BASIN_TOKEN') || setting('BASIN_SQL_TOKEN')
if (!token && !args['dry-run']) throw new Error('set BASIN_TOKEN in the shell or .dev.vars')
const dry = args['dry-run']
const prefix = args.prefix!
if (!/^[a-z0-9_]*$/.test(prefix)) throw new Error('--prefix may only hold a-z, 0-9 and _')

/** Runs wrangler (the token is masked when printed); with --dry-run, writes are only printed. */
function wrangler(argv: string[], opts: { write?: boolean; allowFail?: boolean } = {}): { ok: boolean; out: string } {
  const shown = argv.map((a) => (a === token ? '***' : a)).join(' ')
  if (opts.write && dry) {
    console.log(`  would run: wrangler ${shown}`)
    return { ok: true, out: '' }
  }
  if (opts.write) console.log(`  wrangler ${shown}`)
  try {
    const out = execFileSync(process.env.WRANGLER_BIN || root + 'node_modules/.bin/wrangler', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true, out }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string }
    if (opts.allowFail) return { ok: false, out: (err.stdout ?? '') + (err.stderr ?? '') }
    throw new Error(`wrangler ${shown} failed:\n${err.stdout ?? ''}${err.stderr ?? ''}`)
  }
}

/** `--json` list output. Some wrangler versions print JS object notation instead of JSON, so fall back to the names. */
function list(kind: string[]): { name: string; id?: string; schema?: { fields: Field[] } }[] {
  // one page (20) covers an account's whole quota
  const out = wrangler([...kind, 'list', '--json']).out
  const start = out.indexOf('[')
  try {
    return JSON.parse(out.slice(start))
  } catch {
    return [...out.matchAll(/^ {4}name: '([^']+)'/gm)].map((m) => ({ name: m[1] }))
  }
}

type Field = { name: string; type: string; required: boolean }
const sameSchema = (a: Field[], b: Field[]) =>
  a.length === b.length && a.every((f, i) => f.name === b[i].name && f.type === b[i].type && !!f.required === !!b[i].required)
// the file names the unprefixed stream and sink
const sql = (name: string) =>
  readFileSync(`${root}basin/${name}.pipeline.sql`, 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join(' ')
    .trim()
    .replace(new RegExp(`\\b${name}(_sink)?\\b`, 'g'), (m) => prefix + m)

console.log(`bucket ${bucket}`)
if (!wrangler(['r2', 'bucket', 'info', bucket], { allowFail: true }).ok) wrangler(['r2', 'bucket', 'create', bucket], { write: true })

console.log('catalog')
if (!/Status:\s+active/.test(wrangler(['basin', 'catalog', 'get', bucket], { allowFail: true }).out)) wrangler(['basin', 'catalog', 'enable', bucket], { write: true })
wrangler(['basin', 'catalog', 'compaction', 'enable', bucket, '--target-size', args['compaction-mb']!, '--token', token], { write: true })

const streams = list(['basin', 'pipelines', 'streams'])
const sinks = list(['basin', 'pipelines', 'sinks'])
const pipelines = list(['basin', 'pipelines'])

for (const name of STREAMS) {
  const stream = prefix + name
  console.log(stream)
  const file = `${root}basin/${name}.schema.json`
  const want = (JSON.parse(readFileSync(file, 'utf8')) as { fields: Field[] }).fields
  const have = streams.find((s) => s.name === stream)
  if (have?.schema && !sameSchema(have.schema.fields, want))
    throw new Error(`stream ${stream} exists with a different schema; streams can't change, so bump the version (or delete it)`)
  // Worker binding only: no public HTTP endpoint
  if (!have) wrangler(['basin', 'pipelines', 'streams', 'create', stream, '--schema-file', file, '--http-enabled', 'false'], { write: true })

  const sink = `${stream}_sink`
  if (!sinks.some((s) => s.name === sink))
    wrangler(
      ['basin', 'pipelines', 'sinks', 'create', sink, '--type', 'r2-data-catalog', '--bucket', bucket, '--namespace', args.namespace!, '--table', name,
        '--catalog-token', token, '--compression', 'zstd', '--roll-interval', args['roll-interval']!],
      { write: true },
    )

  const pipeline = `${stream}_pipeline`
  if (!pipelines.some((p) => p.name === pipeline)) wrangler(['basin', 'pipelines', 'create', pipeline, '--sql', sql(name)], { write: true })
}

if (!dry) {
  const ids = new Map(list(['basin', 'pipelines', 'streams']).map((s) => [s.name, s.id]))
  console.log('\ndeploy.jsonc (or wrangler.jsonc) "pipelines":')
  const binding = { logs_v1: 'LOGS', spans_v1: 'SPANS', metrics_v1: 'METRICS' } as Record<string, string>
  for (const name of STREAMS) console.log(`  { "binding": "${binding[name]}", "stream": "${ids.get(prefix + name) ?? '?'}" },`)
}
