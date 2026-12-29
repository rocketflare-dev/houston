// The issue routes' bodies (worker/issues.ts), as the Worker sends and takes them; the SPA and the CLI read them too. Also what
// the `issues` commands' arguments ask of those routes.
import { z } from 'zod'
import { MAX_CHANNELS } from '../monitors.ts'
import { CliSyntaxError, parseTimeRange } from '../query/cli-filters.ts'
import { windowParams, withWindow, type WindowArgs } from '../query/cli-query.ts'
import type { ProjectRef } from '../types.ts'
import type { IssueKind, IssueSource } from './extract.ts'

export const HOUR_MS = 3_600_000
export const ISSUE_STATUSES = ['open', 'resolved', 'ignored'] as const
export type IssueStatus = (typeof ISSUE_STATUSES)[number]

/** Issues a project can hold: past it known ones keep updating and new ones are skipped. */
export const MAX_ISSUES = 5_000
/** Characters of a service, environment or version that are stored (the issue's id is over the whole value). */
export const NAME_STORED_MAX = 200
export const LIST_LIMIT = 50
export const LIST_LIMIT_MAX = 200
/** `?env=` for every environment. An empty one means issues sent without an environment. */
export const ANY_ENV = '*'
/** The environment a list shows when none is asked for, if the project has it. */
export const DEFAULT_ENV = 'production'

export type Issue = {
  id: string
  service: string
  /** null: sent without one */
  env: string | null
  kind: IssueKind
  /** the exception's type; null for a log */
  type: string | null
  /** the normalised message: ids and values replaced */
  title: string
  /** the innermost app frame */
  culprit: string | null
  /** the latest occurrence's service.version */
  version: string | null
  status: IssueStatus
  firstSeen: number
  lastSeen: number
  resolvedAt: number | null
  regressedAt: number | null
  /** open again after it was resolved */
  regressed: boolean
  /** resolved, but seen since in a version it was already known in; `version` says which */
  stillOccurring: boolean
}

/** Occurrences are estimates. Hours are whole, so a window's count can start up to an hour before it. */
export type IssueListItem = Issue & {
  project: ProjectRef
  count: number
  /** first seen in the window */
  isNew: boolean
  /** occurrences per `series.stepMs` from `series.from` */
  spark: number[]
}

/** `GET /api/issues`: latest seen first, of one project or (`?project=*`) of every one. */
export type IssuesResponse = {
  issues: IssueListItem[]
  /** more matched than `limit` */
  truncated: boolean
  window: { from: number; to: number }
  series: { from: number; stepMs: number; points: number }
  /** what was applied; env is `*` for every one, '' for issues without one; null (every project, none asked
   *  for): each project's own default */
  filters: { status: IssueStatus | 'all'; service: string | null; env: string | null }
  /** every one the projects' issues have, whatever the filters */
  services: string[]
  envs: (string | null)[]
  /** issues: of all the projects together. max: what each can hold. full: one of them is, and skips new issues until old
   *  ones go; fullProjects: the slugs of those. recording: false when ISSUES is off */
  capacity: { issues: number; max: number; full: boolean; fullProjects: string[] }
  recording: boolean
}

export type IssueSample = { ts: number; source: IssueSource; traceId: string | null; spanId: string | null; version: string | null }
export type IssueVersion = { version: string; firstSeen: number; lastSeen: number }
export type IssueBucket = { hour: number; logs: number; spans: number }

/** `GET /api/issues/:id`: samples, versions and buckets newest, latest seen and oldest first. */
export type IssueResponse = {
  issue: Issue & { message: string; stack: string | null; resolvedBy: { id: string; email: string } | null }
  /** occurrences in the window */
  count: number
  window: { from: number; to: number }
  buckets: IssueBucket[]
  samples: IssueSample[]
  versions: IssueVersion[]
}

/** `PATCH /api/issues/:id`. */
export const issuePatchSchema = z.object({ status: z.enum(ISSUE_STATUSES) }).strict()
export type IssuePatch = z.infer<typeof issuePatchSchema>
export type IssuePatchResponse = { issue: Issue }

/** `PUT /api/issue-alerts`: the whole of a project's settings. No channels = no alerts. */
export const issueAlertsSchema = z
  .object({
    channelIds: z.array(z.string().max(64)).max(MAX_CHANNELS).default([]),
    /** alert on new log-only issues too (regressions of any issue always alert) */
    includeLogs: z.boolean().default(false),
    /** only this environment; null = every one */
    env: z.string().min(1).max(NAME_STORED_MAX).nullable().default(null),
  })
  .strict()
  .transform((a) => ({ ...a, channelIds: [...new Set(a.channelIds)] }))
export type IssueAlerts = z.output<typeof issueAlertsSchema>
export type IssueAlertsResponse = { alerts: IssueAlerts }

/** The window as the API and the app's links take it: 24 h unless it is stated. */
export const issueWindow = (o: WindowArgs, now = Date.now()): Record<string, string> => windowParams(parseTimeRange(withWindow(o, '24h'), now))

/** `issues list` as a query string: open ones unless told otherwise. */
export const issuesQuery = (o: WindowArgs & { status?: string; service?: string; env?: string }, now = Date.now()): Record<string, string> => ({
  ...issueWindow(o, now),
  status: o.status ?? 'open',
  ...(o.service !== undefined && { service: o.service }),
  ...(o.env !== undefined && { env: o.env }),
})

/** `channel` false: none, alerts off. */
export type AlertArgs = { channel?: string[] | false; logs?: boolean; env?: string; allEnvs?: boolean }
/** Whether they change the settings, or only ask for them. */
export const changesAlerts = (o: AlertArgs) => [o.channel, o.logs, o.env, o.allEnvs].some((v) => v !== undefined)

/** The settings with the arguments laid over them; the API takes them whole. */
export function alertsFrom(a: IssueAlerts, o: AlertArgs): IssueAlerts {
  if (o.env !== undefined && o.allEnvs) throw new CliSyntaxError('--env or --all-envs, not both.')
  if (o.env === '') throw new CliSyntaxError('--env: the name of an environment')
  return {
    channelIds: o.channel === false ? [] : (o.channel ?? a.channelIds),
    includeLogs: o.logs ?? a.includeLogs,
    env: o.allEnvs ? null : (o.env ?? a.env),
  }
}

/** An hour's occurrences: one failure often sends both a log and a span. */
export const hourCount = (b: { logs: number; spans: number }) => Math.max(b.logs, b.spans)

/** The points a window's counts are drawn in: hours up to 2 days, 6 hours up to 8, else days. */
export function issueSeries(from: number, to: number): { from: number; stepMs: number; points: number } {
  const start = from - (from % HOUR_MS)
  const span = to - start
  const stepMs = span <= 49 * HOUR_MS ? HOUR_MS : span <= 8 * 24 * HOUR_MS ? 6 * HOUR_MS : 24 * HOUR_MS
  return { from: start, stepMs, points: Math.max(1, Math.ceil(span / stepMs)) }
}
