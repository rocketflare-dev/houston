import { useMemo, useState, type ReactNode } from 'react'
import { assignSeries } from '../../shared/colors'
import { formatAgo, formatCount, formatTime } from '../../shared/format'
import { ANY_ENV, LIST_LIMIT_MAX, type IssuesResponse } from '../../shared/issues/api'
import { envLabel, issueFilters, issueHref, issuesHref, issuesSearch, type IssueFilters } from '../../shared/issues/view'
import { ALL_PROJECTS } from '../../shared/project-scope'
import type { TimeRange } from '../../shared/query/ast'
import { withRange } from '../../shared/query/range'
import { IssueAlerts } from '../components/IssueAlerts'
import { IssueSpark, IssueStatusBadge, IssueTags } from '../components/IssueParts'
import { PageBar, PageTitle, useRefreshControl, useTimeControl } from '../components/PageChrome'
import { Service } from '../components/Results'
import { Empty, ErrorState, Loading } from '../components/States'
import { rangeLabel } from '../components/TimeRangePicker'
import { api, withProject } from '../lib/api'
import { useGlobalRange } from '../lib/explorer'
import { useProjectScope } from '../lib/project'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'

const STATUSES: { id: IssueFilters['status']; label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'resolved', label: 'Resolved' },
  { id: 'ignored', label: 'Ignored' },
  { id: 'all', label: 'All' },
]

/** Issues (errors grouped as they arrive) seen in the range, latest first, of one project or of every one. Filters live in the URL. */
export function Issues() {
  const project = useProjectScope()
  // keyed: one project's list never shows under another's name
  return <IssueList key={project} project={project} />
}

function IssueList({ project }: { project: string | null }) {
  const all = project === ALL_PROJECTS
  const projects = useSession((s) => s.projects)
  const search = useSearch()
  const range = useGlobalRange()
  const filters = issueFilters(search)
  const [nonce, setNonce] = useState(0)
  useTimeControl(range, (r) => navigate(`/issues?${withRange(location.search, r)}`))
  useRefreshControl(() => setNonce((n) => n + 1))
  const query = issuesSearch(filters, range)
  const list = useAsync(project ? `${project}|${query}|${nonce}` : null, (signal) => api<IssuesResponse>(withProject(`/issues?${query}&limit=${LIST_LIMIT_MAX}`, project!), { signal }))
  const data = list.data
  const issues = data?.issues ?? []
  const colors = useMemo(() => assignSeries(data?.services ?? []), [data])
  const set = (patch: Partial<IssueFilters>) => navigate(issuesHref({ project, filters: { ...filters, ...patch }, range }))
  return (
    <div className="flex h-full flex-col">
      <PageTitle>Issues</PageTitle>
      <PageBar>
        <div className="join" role="group" aria-label="Status">
          {STATUSES.map((s) => (
            <button key={s.id} type="button" className="btn btn-sm join-item" aria-pressed={filters.status === s.id} onClick={() => set({ status: s.id })}>
              {s.label}
            </button>
          ))}
        </div>
        <label className="text-muted flex items-center gap-2 text-[12px]">
          Service
          <select className="select select-sm w-auto max-w-56" value={filters.service ?? ''} onChange={(e) => set({ service: e.target.value || undefined })}>
            <option value="">All services</option>
            {withCurrent(data?.services ?? [], filters.service).map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <EnvFilter filters={filters} data={data} all={all} onChange={(env) => set({ env })} />
        {project && !all && (
          <div className="ms-auto">
            <IssueAlerts project={project} envs={(data?.envs ?? []).filter((e) => e !== null)} recording={data?.recording ?? true} />
          </div>
        )}
      </PageBar>
      {data && !data.recording && (
        <Notice>
          Issues are turned off on this server (<code>ISSUES=off</code>), so new errors are not recorded here. Logs and traces are stored as usual.
        </Notice>
      )}
      {data?.capacity.full && (
        <Notice>
          {all ? (
            <>
              Full, with {data.capacity.max.toLocaleString('en')} issues (the most a project can hold): {data.capacity.fullProjects.map((slug) => projects.find((p) => p.slug === slug)?.name ?? slug).join(', ')}.
            </>
          ) : (
            <>This project is full: it holds {data.capacity.issues.toLocaleString('en')} issues, the most it can.</>
          )} Known issues keep updating, but new errors are not recorded as issues. Logs and traces are stored as usual.
        </Notice>
      )}
      {data?.truncated && <Notice>More issues match than the {issues.length} seen last, shown here. Narrow the filters or the time range to see the others.</Notice>}
      <div className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-base-300 bg-base-200 px-3 py-1 text-[12px]">
        {list.loading && <span className="loading loading-spinner loading-xs" aria-label="Loading" />}
        {data && (
          <span>
            <span className="text-base-content font-mono">
              {issues.length}
              {data.truncated && '+'}
            </span>{' '}
            {data.filters.status === 'all' ? '' : data.filters.status} issue{issues.length === 1 ? '' : 's'} · {data.filters.service ?? 'all services'} · {data.filters.env === null ? 'each project’s default environment' : data.filters.env === ANY_ENV ? 'every environment' : data.filters.env || 'no environment'}
            {all && ' · all projects'}
          </span>
        )}
        <span className="ms-auto">Counts are estimates, kept by the hour.</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-base-100">
        {list.error ? (
          <ErrorState error={list.error} onRetry={list.reload} />
        ) : !data ? (
          list.loading ? <Loading /> : <Empty>Pick a project.</Empty>
        ) : !issues.length ? (
          data.capacity.issues ? <NoMatch data={data} filters={filters} range={range} project={project} /> : <NoIssues recording={data.recording} all={all} />
        ) : (
          <table className="table-dense" aria-label="Issues">
            <thead>
              <tr>
                <th scope="col">Issue</th>
                {all && <th scope="col">Project</th>}
                {data.filters.status === 'all' && <th scope="col">Status</th>}
                <th scope="col">Service</th>
                <th scope="col">Env</th>
                <th scope="col">Trend</th>
                <th scope="col" className="text-end" title="Estimated occurrences in the time range">
                  Count
                </th>
                <th scope="col" className="text-end">First seen</th>
                <th scope="col" className="text-end">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {issues.map((i) => (
                <tr key={i.id}>
                  <td className="w-full max-w-0 min-w-72">
                    <div className="flex min-w-0 items-center gap-2">
                      <a className="link link-hover truncate font-medium" href={issueHref(i.id, { project: i.project.slug, range })} onClick={onLinkClick} title={i.title}>
                        {i.title}
                      </a>
                      <IssueTags issue={i} />
                    </div>
                    <div className="text-muted truncate font-mono text-[11px]" title={i.culprit ?? undefined}>
                      {i.culprit ?? (i.kind === 'log' ? 'error log' : 'no stack frame of your own code')}
                    </div>
                  </td>
                  {all && (
                    <td className="max-w-40 truncate">
                      <a className="link link-hover" href={issuesHref({ project: i.project.slug, filters, range })} onClick={onLinkClick} title={`Only ${i.project.name}`}>
                        {i.project.name}
                      </a>
                    </td>
                  )}
                  {data.filters.status === 'all' && (
                    <td>
                      <IssueStatusBadge status={i.status} />
                    </td>
                  )}
                  <td className="max-w-40" title={i.service}>
                    <Service name={i.service} step={colors.get(i.service)} />
                  </td>
                  <td className={`max-w-32 truncate ${i.env ? '' : 'text-muted'}`} title={i.env ?? 'Sent without an environment'}>
                    {envLabel(i.env)}
                  </td>
                  <td>
                    <IssueSpark values={i.spark} stepMs={data.series.stepMs} />
                  </td>
                  <td className="text-end font-mono">{formatCount(i.count)}</td>
                  <Seen at={i.firstSeen} />
                  <Seen at={i.lastSeen} />
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

const Seen = ({ at }: { at: number }) => (
  <td className="text-muted text-end font-mono whitespace-nowrap" title={formatTime(at, { date: true, millis: false })}>
    {formatAgo(at)}
  </td>
)

const Notice = ({ children }: { children: ReactNode }) => (
  <p className="flex-none border-b border-base-300 bg-base-200 px-3 py-1.5 text-[12px]" role="status">
    <span className="tone-warning font-semibold">Note: </span>
    {children}
  </p>
)

/** A link's value stays pickable when the project has no issue with it. */
const withCurrent = (all: string[], current: string | undefined) => (current && !all.includes(current) ? [current, ...all] : all)

/** An option's value: any text is an environment's name, the empty one included, so undefined needs its own. */
const envValue = (env: string | undefined) => (env === undefined ? '' : `=${env}`)

/** Shows the environment the server applied; a link without one gets its default (production, when there is any), which
 *  with every project (`all`) differs by project, so it is a choice of its own: no `env` in the URL. */
function EnvFilter({ filters, data, all, onChange }: { filters: IssueFilters; data: IssuesResponse | undefined; all: boolean; onChange(env: string | undefined): void }) {
  const applied = all ? filters.env : (filters.env ?? data?.filters.env ?? undefined)
  const named = withCurrent((data?.envs ?? []).filter((e) => e !== null), applied === ANY_ENV ? undefined : applied)
  return (
    <label className="text-muted flex items-center gap-2 text-[12px]">
      Environment
      <select className="select select-sm w-auto max-w-56" value={envValue(applied)} disabled={applied === undefined && !all} onChange={(e) => onChange(e.target.value ? e.target.value.slice(1) : undefined)}>
        {applied === undefined && !all && <option value="">…</option>}
        {all && <option value="">Each project’s default</option>}
        <option value={envValue(ANY_ENV)}>Every environment</option>
        {named.map((e) => (
          <option key={e} value={envValue(e)}>
            {e}
          </option>
        ))}
        {(all || applied !== undefined) && (applied === '' || data?.envs.includes(null)) && <option value={envValue('')}>(none)</option>}
      </select>
    </label>
  )
}

function NoMatch({ data, filters, range, project }: { data: IssuesResponse; filters: IssueFilters; range: TimeRange; project: string | null }) {
  const link = (label: string, href: string) => (
    <a className="btn btn-xs" href={href} onClick={onLinkClick}>
      {label}
    </a>
  )
  const f = data.filters
  const everything = f.status === 'all' && !f.service && f.env === ANY_ENV
  const week = { last: '7d' }
  return (
    <Empty>
      <p>
        No {f.status === 'all' ? '' : `${f.status} `}issue{f.service && <> in {f.service}</>}
        {f.env === null ? ' in any project’s default environment' : f.env !== ANY_ENV && (f.env ? <> in the environment {f.env}</> : ' without an environment')} was seen in this time range ({rangeLabel(range).toLowerCase()}). {project === ALL_PROJECTS ? 'All projects together have' : 'The project has'} {data.capacity.issues.toLocaleString('en')} in all.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {!('last' in range && range.last === week.last) && link('Look at the last 7 days', issuesHref({ project, filters, range: week }))}
        {!everything && link('Clear the filters', issuesHref({ project, filters: { status: 'all', env: ANY_ENV }, range }))}
      </div>
    </Empty>
  )
}

function NoIssues({ recording, all }: { recording: boolean; all: boolean }) {
  const where = all ? 'any project' : 'this project'
  if (!recording) return <Empty>No issues were recorded in {where}.</Empty>
  return (
    <Empty>
      <p>No issues recorded in {where} yet. An error becomes one when it arrives as an exception on a failed span, or as an ERROR or FATAL log:</p>
      <pre className="panel mt-3 inline-block max-w-full overflow-x-auto px-3 py-2 text-start font-mono text-[12px]">
        {`span.recordException(err)
span.setStatus({ code: SpanStatusCode.ERROR })

// or a log record, severity ERROR, with the attributes
//   exception.type, exception.message, exception.stacktrace`}
      </pre>
      <p className="mt-3">It shows here about 10 seconds after it arrives. Errors stored before houston had issues are not picked up; the Explorer still finds them.</p>
    </Empty>
  )
}
