// Home: a card per project, all alike, the ones in trouble first. Issues, monitors and rows received come with the
// overview (D1); the bars and the traffic figures fill in when Basin has answered. How a card lies depends on its width
// (index.css, .project-card). The whole card is one link, to the reason for its colour.
import { hourBars } from '../../../shared/chart'
import { formatCount, formatMs, formatPercent, formatTime } from '../../../shared/format'
import { byTrouble, fillHours, hoursText, projectLink, projectSigns, projectState, type HomeState, type HomeTone, type Hour, type ProjectSign, type Traffic } from '../../../shared/home'
import type { OverviewProject, OverviewResponse } from '../../../shared/overview'
import { onLinkClick } from '../../lib/router'
import { Icon } from '../Icon'
import { stateIcon } from './Card'

const TONE: Record<HomeTone, string> = { ok: 'tone-success', problem: 'tone-error', unknown: 'tone-muted' }
const hhmm = (ms: number) => formatTime(ms, { millis: false }).slice(0, 5)

function Signs({ signs, tone }: { signs: ProjectSign[]; tone: HomeTone }) {
  if (!signs.length) return <span className="text-muted flex-none text-[12px]">{tone === 'ok' ? 'All quiet' : 'Nothing firing'}</span>
  return (
    <span className="flex flex-none items-baseline gap-2.5 text-[12px] font-medium">
      {signs.map((s, i) => (
        <span key={s.kind} className={`whitespace-nowrap ${TONE[tone]} ${i ? 'sign-rest' : ''}`}>
          {s.text}
        </span>
      ))}
      {signs.length > 1 && <span className="sign-count text-muted font-normal">+{signs.length - 1}</span>}
    </span>
  )
}

// the chart's own units, stretched to the room there is
const SLOT = 10
const TALL = 40

/** Requests by the hour, the failed ones at the foot of each bar; a flat line without any. */
function HourBars({ hours }: { hours: Hour[] }) {
  return (
    <svg className="hour-bars" viewBox={`0 0 ${hours.length * SLOT} ${TALL}`} preserveAspectRatio="none" role="img" aria-label={hoursText(hours, hhmm)}>
      <line x1={0} x2={hours.length * SLOT} y1={TALL - 0.5} y2={TALL - 0.5} className="chart-grid" />
      {hourBars(hours, TALL).map(({ total, failed }, i) => (
        <g key={hours[i].at}>
          <rect className="ok" x={i * SLOT + 1} width={SLOT - 2} y={TALL - total} height={total - failed} />
          <rect className="failed" x={i * SLOT + 1} width={SLOT - 2} y={TALL - failed} height={failed} />
        </g>
      ))}
    </svg>
  )
}

/** `rest`: the end of the label, dropped on a narrow card. */
const Figure = ({ label, rest, className = '', children }: { label: string; rest?: string; className?: string; children: React.ReactNode }) => (
  <div className={`flex items-baseline gap-1 whitespace-nowrap ${className}`}>
    <dt className="text-muted order-last text-[11px]">
      {label}
      {rest && <span className="project-long">{rest}</span>}
    </dt>
    <dd className="text-[13px] font-semibold tabular-nums">{children}</dd>
  </div>
)

/** What the face of the card has no room for. */
function extras({ received: r, monitors: m, issues }: OverviewProject): string {
  const lost = [r.rejected && `${formatCount(r.rejected)} rejected`, r.failed && `${formatCount(r.failed)} failed`].filter(Boolean)
  return `${issues.open} open ${issues.open === 1 ? 'issue' : 'issues'}, ${m.total} ${m.total === 1 ? 'monitor' : 'monitors'}. ${[`${formatCount(r.accepted)} rows received`, ...lost].join(', ')} since midnight UTC. Requests, errors and p95 cover the last 24 hours.`
}

/** `traffic`: null while it loads, undefined when it couldn't be read, 'none' without requests. The same for `hours`. */
function ProjectCard({ p, state, link, traffic, hours }: { p: OverviewProject; state: HomeState; link: { href: string; label: string }; traffic: Traffic | 'none' | null | undefined; hours: Hour[] | null | undefined }) {
  const signs = projectSigns(p)
  const more = extras(p)
  const waiting = <span className="text-muted font-normal">…</span>
  const t = traffic === 'none' ? undefined : traffic
  return (
    <li className="panel project-card" data-tone={state.tone}>
      <div className="project-body">
        <div className="project-head">
          <h3 className="flex min-w-0 items-baseline gap-1.5 text-[13px] font-semibold">
            <Icon name={stateIcon(state)} className={`size-3.5 flex-none self-center ${TONE[state.tone]}`} strokeWidth={2} />
            <a href={link.href} onClick={onLinkClick} className="stretch-link truncate" aria-label={link.label} title={`${link.label}. ${more}`}>
              {p.name}
            </a>
          </h3>
          <Signs signs={signs} tone={state.tone} />
          <p className="sr-only">{more}</p>
        </div>
        <dl className="project-figures">
          {t === undefined ? (
            <div className="text-muted col-span-3 text-[12px]">
              <dt className="sr-only">Traffic</dt>
              <dd>{traffic === 'none' ? 'No traffic' : 'Traffic not shown'}</dd>
            </div>
          ) : (
            <>
              <Figure label="req" rest="uests">
                {t ? formatCount(t.requests) : waiting}
              </Figure>
              <Figure label="err" rest="ors">
                {t ? formatPercent(t.errorRate) : waiting}
              </Figure>
              <Figure label="p95">
                {t ? (t.p95Ms === null ? '–' : formatMs(t.p95Ms)) : waiting}
              </Figure>
            </>
          )}
          {p.issues.open > 0 && (
            <Figure className="project-open" label="open">
              {formatCount(p.issues.open)}
            </Figure>
          )}
        </dl>
        <div className="project-chart">{hours && <HourBars hours={hours} />}</div>
      </div>
    </li>
  )
}

/** `traffic`, `hourly`: null while they load, undefined when they couldn't be read. */
export function ProjectCards({ overview, traffic, hourly }: { overview: OverviewResponse; traffic: Map<string, Traffic> | null | undefined; hourly: Map<string, Hour[]> | null | undefined }) {
  return (
    <ul className="project-grid" aria-label="Projects">
      {byTrouble(overview.projects).map((p) => (
        <ProjectCard key={p.id} p={p} state={projectState(p, overview.recording)} link={projectLink(p, overview.recording, overview.attention.monitors)} traffic={traffic && (traffic.get(p.slug) ?? 'none')} hours={hourly && fillHours(hourly.get(p.slug) ?? [], overview.series)} />
      ))}
    </ul>
  )
}
