// Issues API (session required; any signed-in user triages and sets alerts, as with monitors). `?project=<id|slug>` on
// every route. Issues are written by ingest (worker/lib/issues/record.ts), never here.
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import type { AppEnv } from './auth'
import { ISSUE_STATUSES, issueAlertsSchema, issuePatchSchema, LIST_LIMIT, LIST_LIMIT_MAX, NAME_STORED_MAX, type IssueAlertsResponse, type IssuePatchResponse, type IssueResponse, type IssuesResponse, type IssueStatus } from '../shared/issues/api'
import { resolveRange } from '../shared/query/ast'
import { rangeFromSearch } from '../shared/query/range'
import { issuesOn } from './lib/issues/record'
import { getIssueAlerts, issueDetail, listIssues, setIssueAlerts, setIssueStatus } from './lib/issues/store'
import { unknownChannels } from './lib/monitors/store'
import { getProject } from './lib/projects'

type Vars = AppEnv & { Variables: AppEnv['Variables'] & { projectId: string } }

const ISSUE_ID_RE = /^[0-9a-f]{32}$/

const project: MiddlewareHandler<Vars> = async (c, next) => {
  const ref = c.req.query('project')
  const p = ref ? await getProject(c.env.DB, ref) : null
  if (!p) return c.json({ error: ref ? 'project_not_found' : 'project_required' }, ref ? 404 : 400)
  c.set('projectId', p.id)
  await next()
}
const onError = (e: Error, c: Context) => {
  console.error('issues', e)
  return c.json({ error: 'internal' }, 500)
}
const invalid = (e: { issues: { path: PropertyKey[]; message: string }[] }) => e.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }))
const notFound = (c: Context) => c.json({ error: 'not_found' }, 404)

/** ?last=, or ?from=&to= (≤ 30 days); the last 24 h when none is stated, null when it doesn't parse. */
function windowOf(c: Context) {
  const p = new URL(c.req.url).searchParams
  const range = ['last', 'from', 'to'].some((k) => p.has(k)) ? rangeFromSearch(p) : { last: '24h' }
  return range && resolveRange(range, Date.now())
}

export const issues = new Hono<Vars>()
issues.use('*', project)
issues.onError(onError)

// ?status= (open; resolved, ignored, all) &service= &env= (a name, * for every one, empty for none; production when the
// project has it) &limit= and the window: the issues seen in it, latest first
issues.get('/', async (c) => {
  const { status = 'open', service, env, limit = String(LIST_LIMIT) } = c.req.query()
  if (status !== 'all' && !(ISSUE_STATUSES as readonly string[]).includes(status)) return c.json({ error: 'invalid_status', message: `status is one of ${ISSUE_STATUSES.join(', ')} or all.` }, 400)
  if (service !== undefined && (!service || service.length > NAME_STORED_MAX)) return c.json({ error: 'invalid_service' }, 400)
  if (env !== undefined && env.length > NAME_STORED_MAX) return c.json({ error: 'invalid_env' }, 400)
  if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1 || Number(limit) > LIST_LIMIT_MAX) return c.json({ error: 'invalid_limit', message: `limit is 1 to ${LIST_LIMIT_MAX}.` }, 400)
  const w = windowOf(c)
  if (!w) return c.json({ error: 'invalid_window' }, 400)
  const r = await listIssues(c.env.DB, c.get('projectId'), { status: status as IssueStatus | 'all', service, env, limit: Number(limit), ...w })
  return c.json({ ...r, recording: issuesOn(c.env) } satisfies IssuesResponse)
})

issues.get('/:id', async (c) => {
  const w = windowOf(c)
  if (!w) return c.json({ error: 'invalid_window' }, 400)
  const id = c.req.param('id')
  const r = ISSUE_ID_RE.test(id) ? await issueDetail(c.env.DB, c.get('projectId'), id, w) : null
  return r ? c.json(r satisfies IssueResponse) : notFound(c)
})

// body { status }
issues.patch('/:id', async (c) => {
  const p = issuePatchSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!p.success) return c.json({ error: 'invalid_issue', issues: invalid(p.error) }, 400)
  const id = c.req.param('id')
  const issue = ISSUE_ID_RE.test(id) ? await setIssueStatus(c.env.DB, c.get('projectId'), id, p.data.status, c.get('user').id) : null
  return issue ? c.json({ issue } satisfies IssuePatchResponse) : notFound(c)
})

export const issueAlerts = new Hono<Vars>()
issueAlerts.use('*', project)
issueAlerts.onError(onError)

issueAlerts.get('/', async (c) => c.json({ alerts: await getIssueAlerts(c.env.DB, c.get('projectId')) } satisfies IssueAlertsResponse))

// the whole settings: { channelIds, includeLogs, env }; a field left out goes back to its default
issueAlerts.put('/', async (c) => {
  const p = issueAlertsSchema.safeParse(await c.req.json().catch(() => null))
  if (!p.success) return c.json({ error: 'invalid_alerts', issues: invalid(p.error) }, 400)
  const unknown = await unknownChannels(c.env.DB, p.data.channelIds)
  if (unknown.length) return c.json({ error: 'unknown_channel', issues: unknown.map((id) => ({ path: 'channelIds', message: `no channel ${id}` })) }, 400)
  return c.json({ alerts: await setIssueAlerts(c.env.DB, c.get('projectId'), p.data) } satisfies IssueAlertsResponse)
})
