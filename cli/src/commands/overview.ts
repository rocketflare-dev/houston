// overview: every project at a glance, and what needs attention in them. D1 only on the server, so it costs no scan.
import chalk from 'chalk'
import type { Command } from 'commander'
import { formatCount } from '../../../shared/format.ts'
import type { OverviewProject, OverviewResponse } from '../../../shared/overview.ts'
import { act } from '../context.ts'
import { day, stateStyle, table } from '../output.ts'
import { issueFlags } from './issues.ts'
import { condition, muted } from './monitors.ts'
import { aggValue } from './search.ts'

/** Red when there are any. */
const bad = (n: (p: OverviewProject) => number) => (t: string, p: OverviewProject) => (n(p) ? chalk.red(t) : t)

export function overviewText(r: OverviewResponse): string {
  const { monitors, issues, moreIssues } = r.attention
  return [
    ...(monitors.length
      ? [
          table(monitors, [
            { header: 'MONITOR', value: (m) => m.id },
            { header: 'PROJECT', value: (m) => m.project.slug },
            { header: 'STATE', value: (m) => m.state, style: (t, m) => stateStyle(m.state)(t) },
            { header: 'SINCE', value: (m) => day(m.since) },
            { header: 'LAST', value: (m) => aggValue(m.agg.fn, m.agg.field, m.lastValue), right: true },
            { header: 'MUTED', value: muted },
            { header: 'CONDITION', value: condition },
            { header: 'NAME', value: (m) => m.name },
          ]),
          '',
        ]
      : []),
    ...(issues.length
      ? [
          table(issues, [
            { header: 'ISSUE', value: (i) => i.id },
            { header: 'PROJECT', value: (i) => i.project.slug },
            { header: 'FLAGS', value: issueFlags, style: (t) => chalk.red(t) },
            { header: 'COUNT', value: (i) => formatCount(i.count), right: true },
            { header: 'LAST SEEN', value: (i) => day(i.lastSeen) },
            { header: 'SERVICE', value: (i) => i.service, max: 30 },
            { header: 'TITLE', value: (i) => i.title },
          ]),
          ...(moreIssues ? [chalk.dim(`and ${moreIssues} more: houston issues list --all-projects`)] : []),
          '',
        ]
      : []),
    ...(monitors.length || issues.length ? [] : ['Nothing firing, no new or regressed issues in the last 24 hours.', '']),
    table(
      r.projects,
      [
        { header: 'PROJECT', value: (p) => p.slug },
        { header: 'OPEN ISSUES', value: (p) => formatCount(p.issues.open), right: true },
        { header: 'NEW', value: (p) => formatCount(p.issues.new), right: true, style: bad((p) => p.issues.new) },
        { header: 'REGRESSED', value: (p) => formatCount(p.issues.regressed), right: true, style: bad((p) => p.issues.regressed) },
        { header: 'MONITORS', value: (p) => p.monitors.total, right: true },
        { header: 'FIRING', value: (p) => p.monitors.firing, right: true, style: bad((p) => p.monitors.firing) },
        { header: 'IN ERROR', value: (p) => p.monitors.error, right: true, style: bad((p) => p.monitors.error) },
        { header: 'ROWS TODAY (UTC)', value: (p) => formatCount(p.received.accepted), right: true },
        { header: 'REJECTED', value: (p) => formatCount(p.received.rejected), right: true },
        { header: 'FAILED', value: (p) => formatCount(p.received.failed), right: true },
      ],
      'No projects (an admin creates them: `houston projects create <name>`).',
    ),
  ].join('\n')
}

export function registerOverview(program: Command) {
  program
    .command('overview')
    .description('every project over the last 24h: monitors firing, new and regressed issues, and what was received')
    .action(
      act(async (ctx) => {
        const r = await ctx.api().request<OverviewResponse>('GET', '/api/overview')
        ctx.print(r, () => overviewText(r))
        if (!ctx.json && !r.recording) ctx.note('Issues are turned off on this server (ISSUES=off): nothing new is recorded.')
      }),
    )
}
