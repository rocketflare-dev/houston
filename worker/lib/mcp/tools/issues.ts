// Issues (errors, grouped): list, get, and where a project's alerts go.
import { ISSUE_STATUSES, issuesQuery, issueWindow, LIST_LIMIT } from '../../../../shared/issues/api'
import { allProjectsArg, enc, number, projectArg, projectOf, projectsOf, text, tool, windowArgs } from '../tool'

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
]
