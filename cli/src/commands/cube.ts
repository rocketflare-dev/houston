// cube: the semantic layer (Logs, Spans, Metrics cubes): meta, query, sql, explain. A query is drizzle-cube JSON, given
// inline, as @file or - (stdin). Scope: --project <p> sends X-Houston-Project (that project only); without the flag
// (the profile's project is not used here) a query covers every project.
import { readFile } from 'node:fs/promises'
import type { Command } from 'commander'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { fields, table } from '../output.ts'

type Member = { name: string; title?: string; type: string }
type MetaCube = { name: string; title?: string; description?: string; measures: Member[]; dimensions: Member[] }
type LoadResult = { results: { data: Record<string, unknown>[]; annotation?: Record<string, Record<string, unknown>>; cache?: { hit: boolean } }[] }

const headers = (ctx: Ctx): Record<string, string> => (ctx.flags.project ? { 'X-Houston-Project': ctx.flags.project } : {})

const stdin = () =>
  new Promise<string>((r) => {
    let d = ''
    process.stdin.setEncoding('utf8').on('data', (c) => (d += c)).on('end', () => r(d))
  })

/** The query argument: JSON text, @file or - (stdin). */
export async function readQuery(arg: string, read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8')): Promise<Record<string, unknown>> {
  const text = arg === '-' ? await stdin() : arg.startsWith('@') ? await read(arg.slice(1)) : arg
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    throw new CliError('The query isn’t JSON.', { exitCode: EXIT.invalid, hint: `e.g. '{"measures":["Logs.count"],"dimensions":["Logs.severity"]}' or @query.json` })
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new CliError('The query must be a JSON object.', { exitCode: EXIT.invalid })
  return v as Record<string, unknown>
}

/** Result columns in annotation order: dimensions, time dimensions, then measures (else the first row's keys). */
export function resultColumns(r: LoadResult['results'][number]): string[] {
  const a = r.annotation ?? {}
  const keys = [...Object.keys(a.dimensions ?? {}), ...Object.keys(a.timeDimensions ?? {}), ...Object.keys(a.measures ?? {})]
  const row = r.data[0] ?? {}
  // a time dimension's row key carries its granularity (Spans.ts.hour)
  const inRow = keys.flatMap((k) => (k in row ? [k] : Object.keys(row).filter((rk) => rk.startsWith(k + '.'))))
  return inRow.length ? [...new Set(inRow)] : Object.keys(row)
}

export function registerCube(program: Command) {
  const cube = program.command('cube').description('the semantic layer over logs, spans and metrics (drizzle-cube JSON queries); every project unless --project')

  cube
    .command('meta')
    .description('the cubes, their measures and dimensions')
    .action(
      act(async (ctx) => {
        const r = await ctx.api().request<{ cubes: MetaCube[] }>('GET', '/api/cube/meta', { headers: headers(ctx) })
        ctx.print(r, () =>
          r.cubes
            .map((c) =>
              [
                `${c.name}${c.description ? `  ${c.description}` : ''}`,
                table([...c.measures.map((m) => ({ ...m, kind: 'measure' })), ...c.dimensions.map((d) => ({ ...d, kind: 'dimension' }))], [
                  { header: 'member', value: (m) => m.name },
                  { header: 'kind', value: (m) => m.kind },
                  { header: 'type', value: (m) => m.type },
                  { header: 'title', value: (m) => m.title },
                ]),
              ].join('\n'),
            )
            .join('\n\n'),
        )
      }),
    )

  cube
    .command('query <query>')
    .description('run a query: houston cube query \'{"measures":["Spans.p95DurationMs"],"dimensions":["Spans.service"],"timeDimensions":[{"dimension":"Spans.ts","dateRange":"last 7 days"}]}\'')
    .option('--no-cache', 'run it on Basin even if a cached result (≤ CUBE_CACHE_TTL_S old, default 60 s) exists')
    .action(
      act(async (ctx, arg: string, o: { cache: boolean }) => {
        const query = await readQuery(arg)
        // drizzle-cube's bypass: skip the cached read, still store the fresh result
        const h = o.cache ? headers(ctx) : { ...headers(ctx), 'x-cache-control': 'no-cache' }
        const r = await ctx.api().request<LoadResult>('POST', '/api/cube/load', { body: { query }, headers: h })
        const res = r.results?.[0] ?? { data: [] }
        const cols = resultColumns(res)
        ctx.print(r, () => table(res.data, cols.map((c) => ({ header: c, value: (row: Record<string, unknown>) => row[c] }))))
      }),
    )

  cube
    .command('sql <query>')
    .description('the SQL a query runs, with its bounds (project, ts window, __ingest_ts); nothing is run')
    .option('--analysis', 'the dry run instead: validity, cubes used, complexity and the SQL')
    .action(
      act(async (ctx, arg: string, o: { analysis?: boolean }) => {
        const query = await readQuery(arg)
        if (o.analysis) {
          const r = await ctx.api().request<Record<string, unknown>>('POST', '/api/cube/dry-run', { body: { query }, headers: headers(ctx) })
          return ctx.print(r, () => JSON.stringify(r, null, 2))
        }
        const r = await ctx.api().request<{ sql: string; params: unknown[] }>('GET', '/api/cube/sql', { query: { query: JSON.stringify(query) }, headers: headers(ctx) })
        ctx.print(r, () => (r.params?.length ? `${r.sql}\n\n${fields(r.params.map((p, i) => [`$${i + 1}`, p]))}` : r.sql))
      }),
    )

  cube
    .command('explain <query>')
    .description('Basin’s plan for a query (EXPLAIN; reads no data)')
    .action(
      act(async (ctx, arg: string) => {
        const query = await readQuery(arg)
        const r = await ctx.api().request<{ raw?: string }>('POST', '/api/cube/explain', { body: { query }, headers: headers(ctx) })
        ctx.print(r, () => r.raw ?? JSON.stringify(r, null, 2))
      }),
    )
}
