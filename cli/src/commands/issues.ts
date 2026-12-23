// issues: list, get, resolve, reopen, ignore, and the project's issue alerts. Errors are grouped on the server as they
// arrive (worker/lib/issues/); counts are estimates.
import chalk from 'chalk'
import type { Command } from 'commander'
import { formatCount } from '../../../shared/format.ts'
import { ANY_ENV, hourCount, type Issue, type IssueAlerts, type IssueAlertsResponse, type IssueListItem, type IssuePatchResponse, type IssueResponse, type IssuesResponse, type IssueStatus } from '../../../shared/issues/api.ts'
import { ALL_PROJECTS } from '../../../shared/project-scope.ts'
import { CliSyntaxError, parseTimeRange } from '../../../shared/query/cli-filters.ts'
import { act, type Ctx } from '../context.ts'
import { CliError, EXIT } from '../errors.ts'
import { day, fields, inert, stateStyle, table, when } from '../output.ts'

const enc = encodeURIComponent

type WindowOpts = { since?: string; from?: string; to?: string }
type ListOpts = WindowOpts & { status?: string; service?: string; env?: string; limit?: string; url?: boolean; allProjects?: boolean }
type AlertOpts = { channel?: string[] | false; logs?: boolean; env?: string; allEnvs?: boolean }

/** The window as the API and the app's links take it: 24 h unless it is stated. */
export function windowQuery(o: WindowOpts): Record<string, string> {
  try {
    const r = parseTimeRange(o.since || o.from || o.to ? o : { since: '24h' })
    return 'last' in r ? { last: r.last } : { from: String(r.from), to: String(r.to) }
  } catch (e) {
    if (e instanceof CliSyntaxError) throw new CliError(e.message, { exitCode: EXIT.invalid })
    throw e
  }
}

const windowOptions = (c: Command) =>
  c
    .option('--since <duration>', 'the last 1h, 24h, 7d… (default 24h, ≤ 30d)')
    .option('--from <time>', 'start: ISO time, epoch ms, or a duration ago (2h)')
    .option('--to <time>', 'end (default now)')

/** What there is to say about an issue besides its status. */
export const issueFlags = (i: Issue & { isNew?: boolean }) =>
  [i.isNew && 'new', i.regressed && 'regressed', i.stillOccurring && `still occurring in ${i.version ?? '(no version)'}`].filter(Boolean).join(', ')

const envName = (env: string | null) => env ?? '(none)'
const appliedEnv = (env: string | null) => (env === null ? 'each project’s default' : env === ANY_ENV ? 'every one' : env || '(none)')
const url = (ctx: Ctx, path: string, query: Record<string, string>, project = ctx.project()) => `${ctx.cfg.url}${path}?${new URLSearchParams({ project, ...query })}`

/** `every`: of every project, so each row says which. */
export function listText(r: IssuesResponse, every = false): string {
  return table(r.issues, [
    { header: 'ID', value: (i) => i.id },
    ...(every ? [{ header: 'PROJECT', value: (i: IssueListItem) => i.project.slug }] : []),
    { header: 'COUNT', value: (i) => formatCount(i.count), right: true },
    { header: 'LAST SEEN', value: (i) => day(i.lastSeen) },
    { header: 'FIRST SEEN', value: (i) => day(i.firstSeen) },
    { header: 'STATUS', value: (i) => i.status, style: (t, i) => stateStyle(i.status)(t) },
    { header: 'FLAGS', value: issueFlags, style: (t, i) => (i.isNew || i.regressed ? chalk.red(t) : t) },
    { header: 'SERVICE', value: (i) => i.service, max: 30 },
    { header: 'ENV', value: (i) => envName(i.env), max: 20 },
    { header: 'TITLE', value: (i) => i.title },
  ], '(no issues in this window)')
}

export function issueText(r: IssueResponse): string {
  const i = r.issue
  const max = Math.max(1, ...r.buckets.map(hourCount))
  return [
    fields([
      ['title', i.title],
      ['id', i.id],
      ['status', `${i.status}${issueFlags(i) ? ` (${issueFlags(i)})` : ''}`],
      ['service', i.service],
      ['env', envName(i.env)],
      ['type', i.type ?? '(log)'],
      ['culprit', i.culprit],
      ['first seen', day(i.firstSeen)],
      ['last seen', `${day(i.lastSeen)}${i.version ? ` in ${i.version}` : ''}`],
      ['resolved', i.resolvedAt ? `${day(i.resolvedAt)}${i.resolvedBy ? ` by ${i.resolvedBy.email}` : ''}` : '-'],
      ['regressed', day(i.regressedAt)],
      ['count', `${formatCount(r.count)} from ${day(r.window.from)} to ${day(r.window.to)} (estimated)`],
    ]),
    '',
    chalk.dim('latest message'),
    inert(i.message),
    ...(i.stack ? ['', chalk.dim('stack'), inert(i.stack)] : []),
    ...(r.versions.length ? ['', table(r.versions, [{ header: 'VERSION', value: (v) => v.version }, { header: 'FIRST SEEN', value: (v) => day(v.firstSeen) }, { header: 'LAST SEEN', value: (v) => day(v.lastSeen) }])] : []),
    ...(r.buckets.length ? ['', table(r.buckets, [{ header: 'HOUR', value: (b) => day(b.hour) }, { header: 'COUNT', value: (b) => formatCount(hourCount(b)), right: true }, { header: '', value: (b) => '█'.repeat(Math.max(1, Math.round((hourCount(b) / max) * 30))) }])] : []),
    ...(r.samples.length ? ['', table(r.samples, [{ header: 'SAMPLE', value: (s) => when(s.ts) }, { header: 'SOURCE', value: (s) => s.source }, { header: 'VERSION', value: (s) => s.version }, { header: 'TRACE', value: (s) => s.traceId }])] : []),
  ].join('\n')
}

/** The settings with the flags laid over them; the API takes them whole. */
export function alertsFrom(a: IssueAlerts, o: AlertOpts): IssueAlerts {
  if (o.env !== undefined && o.allEnvs) throw new CliError('--env or --all-envs, not both.', { exitCode: EXIT.invalid })
  if (o.env === '') throw new CliError('--env: the name of an environment', { exitCode: EXIT.invalid })
  return {
    channelIds: o.channel === false ? [] : (o.channel ?? a.channelIds),
    includeLogs: o.logs ?? a.includeLogs,
    env: o.allEnvs ? null : (o.env ?? a.env),
  }
}

const alertsText = (a: IssueAlerts) =>
  fields([
    ['channels', a.channelIds.join(', ') || 'none: no issue alerts'],
    ['new error logs', a.includeLogs ? 'yes' : 'no'],
    ['env', a.env ?? 'every one'],
  ])

export function registerIssues(program: Command) {
  const cmd = program.command('issues').description('errors grouped into issues: list, look into, resolve, ignore, alert on')

  windowOptions(cmd.command('list').description('issues seen in the window (default the last 24h), latest first; open ones in production unless told otherwise'))
    .option('--status <status>', 'open, resolved, ignored or all', 'open')
    .option('--service <name>', 'one service')
    .option('--env <env>', `one environment; '${ANY_ENV}' for every one, '' for issues sent without one (default production, if the project has it)`)
    .option('--limit <n>', 'at most (≤ 200)', '50')
    .option('--all-projects', 'every project, not one')
    .option('--url', 'print the app’s link instead')
    .action(
      act(async (ctx, o: ListOpts) => {
        const project = ctx.projects(o.allProjects)
        const every = project === ALL_PROJECTS
        const query = { ...windowQuery(o), status: o.status ?? 'open', ...(o.service !== undefined && { service: o.service }), ...(o.env !== undefined && { env: o.env }) }
        if (o.url) return void process.stdout.write(url(ctx, '/issues', query, project) + '\n')
        const r = await ctx.api().request<IssuesResponse>('GET', '/api/issues', { query: { project, ...query, limit: o.limit } })
        ctx.print(r, () => listText(r, every))
        if (ctx.json) return
        const f = r.filters
        ctx.note(`${r.issues.length} issue${r.issues.length === 1 ? '' : 's'}${r.truncated ? ' (more matched: raise --limit)' : ''} · status ${f.status} · env ${appliedEnv(f.env)}`)
        if (r.capacity.full) ctx.note(`${every ? `Full projects: ${r.capacity.fullProjects.join(', ')}` : 'The project is full'} (${r.capacity.max} issues${every ? ' each' : ''}): known ones keep updating, new errors are not recorded.`)
        if (!r.recording) ctx.note('Issues are turned off on this server (ISSUES=off): nothing new is recorded.')
      }),
    )

  windowOptions(cmd.command('get <id>').description('an issue: its latest message and stack, versions, counts per hour and sample traces'))
    .option('--url', 'print the app’s link instead')
    .action(
      act(async (ctx, id: string, o: WindowOpts & { url?: boolean }) => {
        const query = windowQuery(o)
        if (o.url) return void process.stdout.write(url(ctx, `/issues/${enc(id)}`, query) + '\n')
        const r = await ctx.api().request<IssueResponse>('GET', `/api/issues/${enc(id)}`, { query: { project: ctx.project(), ...query } })
        ctx.print(r, () => issueText(r))
        const s = r.samples.find((x) => x.traceId)
        if (!ctx.json && s) ctx.note(`a trace of it: houston trace ${s.traceId} --ts ${s.ts}`)
      }),
    )

  const triage = (name: string, status: IssueStatus, description: string, done: string) =>
    cmd
      .command(`${name} <id>`)
      .description(description)
      .action(
        act(async (ctx, id: string) => {
          const r = await ctx.api().request<IssuePatchResponse>('PATCH', `/api/issues/${enc(id)}`, { query: { project: ctx.project() }, body: { status } })
          ctx.print(r, () => `${done}: ${inert(r.issue.title)}`)
        }),
      )
  triage('resolve', 'resolved', 'mark it fixed: it reopens as regressed when it is seen in a version it wasn’t seen in before', 'Resolved')
  triage('reopen', 'open', 'back to open', 'Open')
  triage('ignore', 'ignored', 'never reopens or alerts; it is still counted', 'Ignored')

  cmd
    .command('alerts')
    .description('where this project’s issue alerts go, and for what; flags change the settings, the rest stay')
    .option('--channel <id...>', 'the channel ids to use, replacing the current ones (see `houston channels list`)')
    .option('--no-channel', 'no channels: alerts off')
    .option('--logs', 'new error logs without an exception too')
    .option('--no-logs', 'new exceptions only')
    .option('--env <env>', 'only this environment')
    .option('--all-envs', 'every environment')
    .action(
      act(async (ctx, o: AlertOpts) => {
        const query = { project: ctx.project() }
        const now = await ctx.api().request<IssueAlertsResponse>('GET', '/api/issue-alerts', { query })
        const change = [o.channel, o.logs, o.env, o.allEnvs].some((v) => v !== undefined)
        const r = change ? await ctx.api().request<IssueAlertsResponse>('PUT', '/api/issue-alerts', { query, body: alertsFrom(now.alerts, o) }) : now
        ctx.print(r, () => alertsText(r.alerts))
      }),
    )
}
