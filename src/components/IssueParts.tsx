// What the issue pages and the row drawers share: an issue's status and tags, its sparkline, and "View issue" on a row.
import { sparkBars } from '../../shared/chart'
import { formatCount } from '../../shared/format'
import { HOUR_MS, type Issue, type IssueStatus } from '../../shared/issues/api'
import type { IssueSource } from '../../shared/issues/extract'
import { issueId, type IssueIdentity } from '../../shared/issues/fingerprint'
import { issueHref, issueIdentity } from '../../shared/issues/view'
import { onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'
import type { Row } from './Results'

const STATUS: Record<IssueStatus, { label: string; tone: string }> = {
  open: { label: 'Open', tone: 'tone-error' },
  resolved: { label: 'Resolved', tone: 'tone-success' },
  ignored: { label: 'Ignored', tone: 'tone-muted' },
}

export const IssueStatusBadge = ({ status }: { status: IssueStatus }) => <span className={`state-badge ${STATUS[status].tone}`}>{STATUS[status].label}</span>

/** What there is to say besides the status: new in the range, regressed, still occurring. */
export function IssueTags({ issue }: { issue: Issue & { isNew?: boolean } }) {
  const tag = (label: string, tone: string, title: string) => (
    <span className={`badge badge-xs badge-outline flex-none ${tone}`} title={title}>
      {label}
    </span>
  )
  return (
    <>
      {issue.isNew && tag('new', 'tone-info', 'First seen in this time range')}
      {issue.regressed && tag('regressed', 'tone-error', 'Came back after it was resolved, in a new version or without one')}
      {issue.stillOccurring && tag('still occurring', 'tone-warning', `Seen since it was resolved, in a version already known to have it${issue.version ? ` (${issue.version})` : ''}`)}
    </>
  )
}

const W = 96
const H = 16

/** Occurrences over the list's range, as small bars. */
export function IssueSpark({ values, stepMs }: { values: number[]; stepMs: number }) {
  const hours = stepMs / HOUR_MS
  return (
    <svg width={W} height={H} className="tone-error block" role="img" aria-label={`At most ${formatCount(Math.max(0, ...values))} in ${hours === 1 ? 'an hour' : `${hours} hours`}`}>
      <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} className="chart-grid" />
      {sparkBars(values, W, H).map((b) => (
        <rect key={b.x} x={b.x} y={b.y} width={b.w} height={b.h} fill="currentColor" />
      ))}
    </svg>
  )
}

/** The issue a row belongs to, or null when the row is no error (or its project isn't known). */
export function useIssueIdentity(source: IssueSource, row: Row, project: string | null): IssueIdentity | null {
  // the id is a hash over the project's id; pages know it by slug
  const projectId = useSession((s) => s.projects.find((p) => p.slug === project)?.id)
  return projectId ? issueIdentity(source, row, projectId) : null
}

/** A link to the row's issue. Whether it exists is only known there: the page explains it when it doesn't. */
export function IssueLink({ identity, project }: { identity: IssueIdentity; project: string | null }) {
  const key = JSON.stringify(identity)
  return <HashedLink key={key} hash={key} identity={identity} project={project} />
}

function HashedLink({ hash, identity, project }: { hash: string; identity: IssueIdentity; project: string | null }) {
  // no link where the browser has no crypto.subtle (plain http on another host than localhost)
  const id = useAsync(hash, () => issueId(identity)).data
  if (!id) return null
  return (
    <a className="btn btn-xs" href={issueHref(id, { project })} onClick={onLinkClick}>
      View issue
    </a>
  )
}
