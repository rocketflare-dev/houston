// Issues as the app shows them: the pages' links and filters in the URL, which issue a row on screen belongs to, the
// chart, and the queries behind an issue (its samples in the Explorer, its service's deploys).
import type { Buckets } from '../chart.ts'
import type { QueryInput, TimeRange } from '../query/ast.ts'
import { withRange } from '../query/range.ts'
import { defaultState, EXPLORER_PATH, stateToSearch, traceHref, valueFilter } from '../query/url.ts'
import { ERROR_WHEN } from '../signals.ts'
import { ANY_ENV, hourCount, HOUR_MS, ISSUE_STATUSES, NAME_STORED_MAX, type Issue, type IssueBucket, type IssueSample, type IssueStatus } from './api.ts'
import { occurrenceOf, type IssueSource } from './extract.ts'
import type { IssueIdentity } from './fingerprint.ts'

export const ISSUES_PATH = '/issues'
export const DEPLOY_EVENT = 'deployment.finished'

/** env as the API takes it: absent = its default, ANY_ENV, or '' for issues sent without one. */
export type IssueFilters = { status: IssueStatus | 'all'; service?: string; env?: string }

/** The list's filters in a query string; anything the API would refuse is dropped, so a hand-edited link still opens. */
export function issueFilters(search: string | URLSearchParams): IssueFilters {
  const p = typeof search === 'string' ? new URLSearchParams(search) : search
  const status = p.get('status') as IssueFilters['status'] | null
  const service = p.get('service')
  const env = p.get('env')
  return {
    status: status && (status === 'all' || ISSUE_STATUSES.includes(status)) ? status : 'open',
    ...(service && service.length <= NAME_STORED_MAX && { service }),
    ...(env !== null && env.length <= NAME_STORED_MAX && { env }),
  }
}

/** The filters and range as a query string, for the page's address and the API alike (open is the default of both). */
export function issuesSearch(f: IssueFilters, range?: TimeRange): string {
  const p = new URLSearchParams()
  if (f.status !== 'open') p.set('status', f.status)
  if (f.service) p.set('service', f.service)
  if (f.env !== undefined) p.set('env', f.env)
  return range ? withRange(p.toString(), range) : p.toString()
}

/** `/issues`; without a range the page uses the remembered one. */
export function issuesHref(o: { project?: string | null; filters?: IssueFilters; range?: TimeRange } = {}): string {
  const p = new URLSearchParams(issuesSearch(o.filters ?? { status: 'open' }, o.range))
  if (o.project) p.set('project', o.project)
  return ISSUES_PATH + (p.size ? `?${p}` : '')
}

/** One issue's page. */
export function issueHref(id: string, o: { project?: string | null; range?: TimeRange } = {}): string {
  const p = o.project ? new URLSearchParams({ project: o.project }).toString() : ''
  const q = o.range ? withRange(p, o.range) : p
  return `${ISSUES_PATH}/${id}${q ? '?' + q : ''}`
}

/** What `issueId` hashes for a row from the query API or the tail, neither of which has `project_id`; null: no error. */
export function issueIdentity(source: IssueSource, row: Record<string, unknown>, projectId: string): IssueIdentity | null {
  const o = occurrenceOf(source, row)
  return o ? { projectId, service: o.service, env: o.env ?? null, fingerprint: o.fingerprint } : null
}

/** The chart's bars are hours up to 8 days, else 6 hours. */
const HOURLY_MAX_MS = 8 * 24 * HOUR_MS

/** An issue's hourly counts as TimeChart takes them, zeros included, from the whole hour the window starts in. */
export function issueBuckets(rows: readonly IssueBucket[], from: number, to: number): Buckets {
  const bucketMs = to - from <= HOURLY_MAX_MS ? HOUR_MS : 6 * HOUR_MS
  const first = from - (from % HOUR_MS)
  const starts: number[] = []
  for (let t = first; t < to; t += bucketMs) starts.push(t)
  const values = starts.map(() => 0)
  for (const b of rows) {
    const i = Math.floor((b.hour - first) / bucketMs)
    if (i >= 0 && i < values.length) values[i] += hourCount(b)
  }
  return { starts, bucketMs, series: [{ key: 'errors', label: 'errors', values, total: values.reduce((a, v) => a + v, 0) }] }
}

/** Where a sample is looked at: its trace, else the errors of its service and environment around its time. */
export function sampleHref(s: IssueSample, issue: Pick<Issue, 'service' | 'env'>, project: string | null): string {
  if (s.traceId) return traceHref(s.traceId, { ts: s.ts, span_id: s.spanId }, project, { span: true })
  const pad = 5 * 60_000
  const filters = [valueFilter('service', issue.service), valueFilter('env', issue.env), ERROR_WHEN[s.source]!]
  return `${EXPLORER_PATH}?${stateToSearch({ ...defaultState(s.source), ...(project && { project }), range: { from: s.ts - pad, to: s.ts + pad }, filters })}`
}

/** The finished deploys of an issue's service, in its environment when it has one, latest first. */
export const deploysQuery = (issue: Pick<Issue, 'service' | 'env'>, window: { from: number; to: number }): QueryInput => ({
  signal: 'logs',
  timeRange: { from: window.from, to: window.to },
  filters: [valueFilter('event_name', DEPLOY_EVENT), valueFilter('service', issue.service), ...(issue.env ? [valueFilter('env', issue.env)] : [])],
  limit: 20,
})

/** A day ending an hour after an issue was last seen: where to look when the chosen range has none of it. */
export const lastSeenRange = (lastSeen: number): TimeRange => ({ from: Math.max(0, lastSeen - 23 * HOUR_MS), to: lastSeen + HOUR_MS })

export const envLabel = (env: string | null) => (env === ANY_ENV ? 'every environment' : env || '(none)')
