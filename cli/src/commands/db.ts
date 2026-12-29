// db: database statements, of a project or (`--all-projects`) of every one in one list. `candidates` is what to optimise, `queries` every statement with its numbers,
// `query` one of them with its SQL. Lists name a statement by its summary and id, never by its SQL.
import chalk from 'chalk'
import type { Command } from 'commander'
import { candidateEvidence, DB_KIND_LABEL, DB_KINDS, DB_SORTS, exampleTraces, type DbCandidate, type DbStatement, type TraceRef } from '../../../shared/db-insights.ts'
import { formatCount, formatPercent } from '../../../shared/format.ts'
import { CANDIDATES_LIMIT, candidatesAnswer, databaseHref, DB_DEFAULT_SINCE, dbId, dbKinds, dbSort, dbWindow, STATEMENTS_LIMIT, STATEMENTS_SORT, statementsAnswer, type DbView } from '../../../shared/db-view.ts'
import { ALL_PROJECTS } from '../../../shared/project-scope.ts'
import type { TimeRange } from '../../../shared/query/ast.ts'
import { windowParams, type WindowArgs } from '../../../shared/query/cli-query.ts'
import type { DbQueriesResponse } from '../../../shared/query/responses.ts'
import { formatSql, sqlText } from '../../../shared/sql-format.ts'
import { noStatementText, statementAnswer } from '../../../shared/statement-sql.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT, toInvalid } from '../errors.ts'
import { cell, dur, fields, inert, table } from '../output.ts'
import { limitOf, metaNote } from './search.ts'

type PageOpts = WindowArgs & { url?: boolean }
type ListOpts = PageOpts & { limit?: string; allProjects?: boolean }

export const windowOptions = (cmd: Command) =>
  cmd
    .option('--since <duration>', `the last 1h, 24h, 7d… (default ${DB_DEFAULT_SINCE}, at most 7d)`)
    .option('--from <time>', 'start: ISO time, epoch ms, or a duration ago (2h)')
    .option('--to <time>', 'end (default now)')
const pageOptions = (cmd: Command) => windowOptions(cmd).option('--url', 'print the link to the Database page instead')
const listOptions = (cmd: Command) => pageOptions(cmd).option('--all-projects', 'every project in one list, not one')

export const windowOf = (o: WindowArgs) => toInvalid(() => dbWindow(o))

const load = (ctx: Ctx, r: TimeRange, project: string) => ctx.api().request<DbQueriesResponse>('GET', '/api/db/queries', { query: { project, ...windowParams(r) } })

const printUrl = (ctx: Ctx, range: TimeRange, view: Partial<DbView>, project = ctx.project()) => void process.stdout.write(`${ctx.cfg.url}${databaseHref({ project, range, ...view })}\n`)

/** The flags that make a printed command look at the same thing. `slug`: the row's project, in a list of every one. */
const projectFlag = (ctx: Ctx, slug = ctx.flags.project) => (slug ? ` --project ${slug}` : '')
const windowFlags = (r: TimeRange) => ('last' in r ? (r.last === DB_DEFAULT_SINCE ? '' : ` --since ${r.last}`) : ` --from ${r.from} --to ${r.to}`)
const traceCommand = (ctx: Ctx, t: TraceRef, slug?: string) => `houston trace ${t.traceId} --ts ${t.ts}${projectFlag(ctx, slug)}`

function listNote(ctx: Ctx, r: DbQueriesResponse, shown: number, of: number, what: string, every: boolean) {
  if (ctx.json) return
  if (shown < of) ctx.note(`${shown} of ${of} ${what}: --limit shows more`)
  if (r.totals.truncated && every) {
    const cut = r.projects.filter((p) => p.totals.truncated).map((p) => `${cell(p.project.slug)} (${r.queries.filter((s) => s.project.slug === p.project.slug).length} of about ${formatCount(p.totals.statements)})`)
    ctx.note(`not every statement is looked at: the ones with the most time, the first by every other sort, and some of each project; cut: ${cut.join(', ')}`)
  } else if (r.totals.truncated) ctx.note(`only the ${r.queries.length} statements with the most time are looked at, of about ${formatCount(r.totals.statements)}`)
  if (r.totals.unreadable) ctx.note(`${formatCount(r.totals.unreadable)} calls have attributes too large to read: they are grouped by span name, without rows or SQL`)
  metaNote(ctx, r.queries.length, r.meta)
}

const candidateText = (ctx: Ctx, r: TimeRange, every: boolean) => (c: DbCandidate, i: number) =>
  [
    `${i + 1}. ${every ? `${cell(c.project.slug)}  ` : ''}${chalk.bold(cell(c.summary))}  ${DB_KIND_LABEL[c.kind].toLowerCase()}  ${dur(c.timeAtStakeNs)} at stake`,
    `   ${candidateEvidence(c, every)}`,
    `   ${cell(c.next)}`,
    ...(c.trace ? [chalk.dim(`   ${cell(traceCommand(ctx, c.trace, every ? c.project.slug : undefined))}`)] : []),
    chalk.dim(`   ${cell(`houston db query ${c.id}${windowFlags(r)}${projectFlag(ctx, every ? c.project.slug : undefined)}`)}`),
  ].join('\n')

const statementsTable = (list: DbStatement[], every: boolean) =>
  table(
    list,
    [
      ...(every ? [{ header: 'PROJECT', value: (s: DbStatement) => s.project.slug }] : []),
      { header: 'TOTAL', value: (s) => dur(s.totalNs), right: true },
      { header: 'CALLS', value: (s) => formatCount(s.calls), right: true },
      { header: 'P50', value: (s) => dur(s.p50Ns), right: true },
      { header: 'P95', value: (s) => `${s.approximate ? '~' : ''}${dur(s.p95Ns)}`, right: true },
      { header: 'MAX', value: (s) => dur(s.maxNs), right: true },
      { header: 'ERR%', value: (s) => formatPercent(s.errors / s.calls), right: true, style: (t, s) => (s.errors ? chalk.red(t) : t) },
      { header: 'ROWS', value: (s) => (s.rows ? formatCount(Math.round(s.rows.avg)) : '-'), right: true },
      { header: 'PER TRACE', value: (s) => formatCount(Math.round(s.perTrace.p95)), right: true },
      { header: 'ID', value: (s) => s.id },
      { header: 'STATEMENT', value: (s) => s.summary },
    ],
    '(no database calls in this window)',
  )

function statementText(ctx: Ctx, s: DbStatement, candidates: DbCandidate[]): string {
  const { traces, p95, max } = s.perTrace
  const parts = [
    fields([
      ['statement', s.summary],
      ['services', s.services.join(', ')],
      ['time', `${dur(s.totalNs)} in ${formatCount(s.calls)} calls`],
      ['latency', `p50 ${dur(s.p50Ns)}, p95 ${dur(s.p95Ns)}, max ${dur(s.maxNs)}${s.approximate ? ' (percentiles approximate)' : ''}`],
      ['slow calls', s.slow.calls ? `${formatCount(s.slow.calls)}: ${formatCount(s.slow.first)} first in their trace, ${formatCount(s.slow.alone)} alone in it` : '0'],
      ['errors', `${formatCount(s.errors)} (${formatPercent(s.errors / s.calls)})`],
      ['rows', s.rows ? `${formatCount(Math.round(s.rows.avg))} on average, at most ${formatCount(s.rows.max)}` : null],
      ['per trace', `p95 ${formatCount(Math.round(p95))}, at most ${formatCount(max)}, in ${formatCount(traces)} traces`],
    ]),
  ]
  if (candidates.length) parts.push(candidates.map((c) => `${DB_KIND_LABEL[c.kind]}: ${candidateEvidence(c)}\n  ${cell(c.next)}`).join('\n'))
  parts.push(
    table(s.callers, [
      { header: 'TIME', value: (c) => dur(c.totalNs), right: true },
      { header: 'CALLS', value: (c) => formatCount(c.calls), right: true },
      { header: 'CALLED BY', value: (c) => c.path ?? '(unknown)' },
    ], '(no callers)') + (s.moreCallers ? chalk.dim(`\n(and ${s.moreCallers} more)`) : ''),
  )
  const refs = exampleTraces(s)
  if (refs.length) parts.push(table(refs, [{ header: 'TRACE WITH', value: (x) => x.what }, { header: 'COMMAND', value: (x) => traceCommand(ctx, x.trace) }]))
  return parts.join('\n\n')
}

export function registerDb(program: Command) {
  const db = program.command('db').description('database statements: what to optimise, their numbers, their SQL')

  listOptions(db.command('candidates').description('what to optimise in the database, the most time at stake first'))
    .option('--kind <kinds>', `only these, comma-separated: ${DB_KINDS.join(', ')}`)
    .option('--limit <n>', `how many (default ${CANDIDATES_LIMIT})`)
    .action(
      act(async (ctx, o: ListOpts & { kind?: string }) => {
        const kinds = toInvalid(() => dbKinds(o.kind))
        const n = limitOf(o, CANDIDATES_LIMIT)
        const range = windowOf(o)
        const project = ctx.projects(o.allProjects)
        const every = project === ALL_PROJECTS
        if (o.url) return printUrl(ctx, range, { kinds: o.kind === undefined ? [] : [...kinds] }, project)
        const r = await load(ctx, range, project)
        const { answer, of } = candidatesAnswer(r, kinds, n)
        const { candidates } = answer
        ctx.print(answer, () =>
          candidates.length ? candidates.map(candidateText(ctx, range, every)).join('\n\n') : chalk.dim(r.totals.calls ? '(nothing stands out in this window)' : '(no database calls in this window)'),
        )
        listNote(ctx, r, candidates.length, of, 'candidates', every)
      }),
    )

  listOptions(db.command('queries').description('every statement with its time, latency, errors, rows and repeats per trace'))
    .option('--sort <by>', DB_SORTS.join(', '), STATEMENTS_SORT)
    .option('--limit <n>', `how many (default ${STATEMENTS_LIMIT}; the server gives at most 200)`)
    .action(
      act(async (ctx, o: ListOpts & { sort: string }) => {
        const sort = toInvalid(() => dbSort(o.sort))
        const n = limitOf(o, STATEMENTS_LIMIT)
        const range = windowOf(o)
        const project = ctx.projects(o.allProjects)
        const every = project === ALL_PROJECTS
        if (o.url) return printUrl(ctx, range, { sort }, project)
        const r = await load(ctx, range, project)
        const { answer, of } = statementsAnswer(r, sort, n)
        ctx.print(answer, () => statementsTable(answer.queries, every))
        listNote(ctx, r, answer.queries.length, of, 'statements', every)
      }),
    )

  pageOptions(db.command('query <id>').description('one statement: its SQL (literals show as ?), numbers, callers and traces; the id from the lists, or a span’s houston.db.query_hash')).action(
    act(async (ctx, raw: string, o: PageOpts) => {
      const id = toInvalid(() => dbId(raw), 'Ids are in `houston db queries`; a span has its own as houston.db.query_hash.')
      const range = windowOf(o)
      if (o.url) return printUrl(ctx, range, { statement: id })
      const project = ctx.project()
      const { answer, stats } = await statementAnswer(ctx.api().request, { project, id, range })
      if (!answer) throw new CliError(noStatementText(id), { exitCode: EXIT.notFound, hint: 'Try a wider window (--since 7d), or see `houston db queries`.' })
      const { text, statement, candidates } = answer
      ctx.print(answer, () =>
        [text === null ? chalk.dim('(no SQL is stored for this statement)') : inert(sqlText(formatSql(text))), ...(statement ? [statementText(ctx, statement, candidates)] : [])].join('\n\n'),
      )
      if (ctx.json) return
      if (stats instanceof Error) return ctx.note(`no numbers: ${stats.message}`)
      if (!statement) ctx.note(stats.totals.truncated ? 'no numbers: not among the statements with the most time in this window' : 'no calls in this window: try --since 7d')
      metaNote(ctx, stats.queries.length, stats.meta)
    }),
  )
}
