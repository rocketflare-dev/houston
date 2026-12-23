// Home: what is wrong now, in any project. Monitors firing or failing first, then new and regressed issues with their
// occurrences over the day. All in the error tone, like the band and the cards: filled for firing and regressed, an outline
// for the rest.
import { formatAgo, formatCount, formatTime } from '../../../shared/format'
import { issueHref, issuesHref } from '../../../shared/issues/view'
import { COMPARISON_LABEL, conditionText, formatValue } from '../../../shared/monitors'
import { OVERVIEW_LAST, type OverviewIssue, type OverviewMonitor, type OverviewResponse } from '../../../shared/overview'
import { ALL_PROJECTS } from '../../../shared/project-scope'
import type { ProjectRef } from '../../../shared/types'
import { monitorHref, monitorsHref, mutedForever } from '../../lib/monitors'
import { onLinkClick } from '../../lib/router'
import { IssueSpark } from '../IssueParts'
import { HeaderLink, Panel } from './Card'

const range = { last: OVERVIEW_LAST }

type RowProps = { state: React.ReactNode; tag?: React.ReactNode; href: string; title: string; project: ProjectRef; projectHref: string; detail: string; more?: string; figures: React.ReactNode; at: number; atTitle: string }

/** The title's link covers the row; only the project's own link lies over it. */
function Row({ state, tag, href, title, project, projectHref, detail, more, figures, at, atTitle }: RowProps) {
  return (
    <li className="attention-row">
      <span className="flex gap-1">{state}</span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-baseline gap-2">
          <a href={href} onClick={onLinkClick} className="stretch-link truncate text-[13px] leading-[18px] font-medium" title={[title, detail, more, `${atTitle} ${formatTime(at, { date: true })}`].filter(Boolean).join('\n')}>
            {title}
          </a>
          {tag}
        </div>
        <p className="text-muted flex min-w-0 gap-1.5 text-[12px] leading-4">
          <a href={projectHref} onClick={onLinkClick} className="link link-hover relative z-1 max-w-[50%] flex-none truncate" title={`Only ${project.name}`}>
            {project.name}
          </a>
          <span aria-hidden>/</span>
          <span className="truncate">{detail}</span>
        </p>
      </div>
      <div className="attention-figures">
        {figures}
        <span className="text-muted text-end font-mono text-[12px] whitespace-nowrap">{formatAgo(at)}</span>
      </div>
    </li>
  )
}

function MonitorRow({ m }: { m: OverviewMonitor }) {
  const firing = m.state === 'firing'
  return (
    <Row
      state={
        <span className={`badge badge-sm ${firing ? 'badge-error' : 'badge-outline tone-error'}`}>
          {firing && <span className="live-dot" />}
          {firing ? 'firing' : 'error'}
        </span>
      }
      tag={m.mutedUntil !== null && <span className="badge badge-xs badge-outline tone-muted flex-none">muted</span>}
      href={monitorHref(m, m.project.slug)}
      title={m.name}
      project={m.project}
      projectHref={monitorsHref(m.project.slug)}
      detail={firing ? conditionText(m) : (m.lastError ?? 'The check failed')}
      more={m.mutedUntil === null ? undefined : mutedForever(m) ? 'Muted until it is unmuted' : `Muted until ${formatTime(m.mutedUntil, { date: true, millis: false })}`}
      figures={
        <span className="reading text-end whitespace-nowrap">
          {firing && (
            <>
              <span className="tone-error text-[15px] font-semibold tabular-nums">{formatValue(m.agg, m.lastValue)}</span>{' '}
              <span className="text-muted text-[12px]">
                {COMPARISON_LABEL[m.op]} {formatValue(m.agg, m.threshold)}
              </span>
            </>
          )}
        </span>
      }
      at={m.since}
      atTitle={firing ? 'Firing since' : 'Failing since'}
    />
  )
}

function IssueRow({ i, stepMs }: { i: OverviewIssue; stepMs: number }) {
  return (
    <Row
      state={
        <>
          {i.regressed && (
            <span className="badge badge-sm badge-error">
              regressed
            </span>
          )}
          {i.isNew && (
            <span className="badge badge-sm badge-outline tone-error">
              new
            </span>
          )}
        </>
      }
      href={issueHref(i.id, { project: i.project.slug, range })}
      title={i.title}
      project={i.project}
      projectHref={issuesHref({ project: i.project.slug, range })}
      detail={i.env ? `${i.service}, ${i.env}` : i.service}
      more={`About ${formatCount(i.count)} in the last 24 hours`}
      figures={
        <>
          <IssueSpark values={i.spark} stepMs={stepMs} />
          <span className="text-end font-mono text-[13px]">
            {formatCount(i.count)}
          </span>
        </>
      }
      at={i.lastSeen}
      atTitle="Last seen"
    />
  )
}

export function Attention({ data }: { data: OverviewResponse }) {
  const { monitors, issues, moreIssues } = data.attention
  return (
    <Panel
      title="Needs attention"
      actions={
        <>
          <HeaderLink href={issuesHref({ project: ALL_PROJECTS })}>All issues</HeaderLink>
          <HeaderLink href={monitorsHref(ALL_PROJECTS)}>All monitors</HeaderLink>
        </>
      }
    >
      {!monitors.length && !issues.length ? (
        <p className="px-3 py-3">{data.recording ? 'Nothing firing, no new or regressed issues in the last 24 hours.' : 'Nothing firing.'}</p>
      ) : (
        <div className="@container">
          <ul className="attention-list">
            {monitors.map((m) => (
              <MonitorRow key={m.id} m={m} />
            ))}
            {issues.map((i) => (
              <IssueRow key={i.id} i={i} stepMs={data.series.stepMs} />
            ))}
          </ul>
        </div>
      )}
      {moreIssues > 0 && (
        <p className="border-t border-base-300 px-3 py-2 text-[12px]">
          <a className="link" href={issuesHref({ project: ALL_PROJECTS, range })} onClick={onLinkClick}>
            {moreIssues} more new or regressed {moreIssues === 1 ? 'issue' : 'issues'}
          </a>
        </p>
      )}
      {!data.recording && <p className="text-muted border-t border-base-300 px-3 py-2 text-[12px]">Issues are turned off on this server, so new errors aren’t listed here.</p>}
    </Panel>
  )
}
