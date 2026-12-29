// Issues (errors, grouped): list, get, triage, and where a project's alerts go. `issues alerts` is two tools: reading the
// settings, and changing them.
import { alertsFrom, changesAlerts, ISSUE_STATUSES, issuesQuery, issueWindow, LIST_LIMIT, type IssueAlertsResponse, type IssueStatus } from '../../../../shared/issues/api'
import { ToolError } from '../errors'
import { allProjectsArg, enc, flag, number, ON_REQUEST, projectArg, projectOf, projectsOf, strings, text, tool, windowArgs } from '../tool'

/** Undone by another of them, so not destructive. */
const triage = (name: string, title: string, status: IssueStatus, does: string) =>
  tool({
    name,
    title,
    description: `${does} ${ON_REQUEST}`,
    input: { id: text('from issues_list or overview'), ...projectArg },
    writes: true,
    idempotent: true,
    run: (api, a) => api.request('PATCH', `/api/issues/${enc(a.id)}`, { query: { project: projectOf(a) }, body: { status } }),
  })

export const issueTools = [
  tool({
    name: 'issues_list',
    title: 'Issues',
    description:
      'Errors grouped into issues, latest first, with estimated counts and whether each is new or regressed. Start here for "what is failing?"; it scans no telemetry. Open ones in production unless told otherwise. Then issues_get.',
    input: {
      ...projectArg,
      ...allProjectsArg,
      ...windowArgs('24h'),
      status: text(`${ISSUE_STATUSES.join(', ')} or all (default open)`).optional(),
      service: text('one service').optional(),
      env: text('one environment; * for every one, empty for issues without one (default production, if the project has it)').optional(),
      limit: number(`default ${LIST_LIMIT}, at most 200`).optional(),
    },
    writes: false,
    run: (api, a) => api.request('GET', '/api/issues', { query: { project: projectsOf(a), ...issuesQuery(a), limit: a.limit ?? String(LIST_LIMIT) } }),
  }),
  tool({
    name: 'issues_get',
    title: 'Issue',
    description: 'One issue: its latest message and stack trace, the versions it was seen in, counts per hour and sample traces. Then trace with a sample’s traceId and ts.',
    input: { id: text('from issues_list or overview'), ...projectArg, ...windowArgs('24h') },
    writes: false,
    run: (api, a) => api.request('GET', `/api/issues/${enc(a.id)}`, { query: { project: projectOf(a), ...issueWindow(a) } }),
  }),
  tool({
    name: 'issues_alerts',
    title: 'Issue alerts',
    description: 'Where a project’s issue alerts are sent, and for which issues. No channels means alerts are off.',
    input: { ...projectArg },
    writes: false,
    run: (api, a) => api.request('GET', '/api/issue-alerts', { query: { project: projectOf(a) } }),
  }),
  triage('issues_resolve', 'Resolve an issue', 'resolved', 'Marks an issue fixed. It reopens as regressed when it is seen in a version it wasn’t seen in before.'),
  triage('issues_reopen', 'Reopen an issue', 'open', 'Puts a resolved or ignored issue back to open.'),
  triage('issues_ignore', 'Ignore an issue', 'ignored', 'Ignores an issue: it never reopens or alerts, but is still counted. issues_reopen undoes it.'),
  tool({
    name: 'issues_alerts_set',
    title: 'Set issue alerts',
    description: `Changes where a project’s issue alerts are sent, and for which issues. Only the arguments given change; channel replaces the whole list, so read issues_alerts first. ${ON_REQUEST}`,
    input: {
      ...projectArg,
      channel: strings('channel ids, from channels_list, replacing the current ones; [] for none, which turns alerts off').optional(),
      logs: flag('new error logs without an exception too (false: new exceptions only)').optional(),
      env: text('only this environment').optional(),
      all_envs: flag('every environment, instead of env').optional(),
    },
    writes: true,
    destructive: true,
    idempotent: true,
    run: async (api, a) => {
      const query = { project: projectOf(a) }
      // all_envs: false says nothing: which one is env's to say
      const change = { channel: a.channel, logs: a.logs, env: a.env, allEnvs: a.all_envs || undefined }
      if (!changesAlerts(change)) throw new ToolError('invalid_arguments', 'Nothing to change.', 'Give channel, logs, env or all_envs; issues_alerts reads the settings.')
      const now = await api.request<IssueAlertsResponse>('GET', '/api/issue-alerts', { query })
      return api.request('PUT', '/api/issue-alerts', { query, body: alertsFrom(now.alerts, change) })
    },
  }),
]
