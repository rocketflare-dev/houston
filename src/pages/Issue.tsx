import { useMemo, useState, type ReactNode } from 'react'
import { toneVar } from '../../shared/colors'
import { eventsHref } from '../../shared/events'
import { formatAgo, formatCount, formatTime, toMs } from '../../shared/format'
import type { Issue as IssueT, IssuePatchResponse, IssueResponse, IssueStatus } from '../../shared/issues/api'
import { DEPLOY_EVENT, deploysQuery, envLabel, issueBuckets, issueHref, issuesHref, lastSeenRange, sampleHref } from '../../shared/issues/view'
import type { TimeRange } from '../../shared/query/ast'
import { withRange } from '../../shared/query/range'
import type { RowsResponse } from '../../shared/query/responses'
import { Section } from '../components/Detail'
import { IssueStatusBadge, IssueTags } from '../components/IssueParts'
import { PageBar, PageTitle, useItemProject, useRefreshControl, useTimeControl } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { TimeChart } from '../components/TimeChart'
import { api, ApiError, errorText, withProject } from '../lib/api'
import { useGlobalRange } from '../lib/explorer'
import { navigate, onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'

const ERROR = toneVar('error')
const at = (ms: number) => formatTime(ms, { date: true, millis: false })

/** One issue: how often, its latest message and stack, samples, versions and deploys, and resolve / ignore / reopen. */
export function Issue({ id }: { id: string }) {
  const { project, list } = useItemProject('issue')
  return <IssuePage key={project} id={id} project={project} list={list} />
}

/** `list`: the project its list goes back to, or all of them. */
function IssuePage({ id, project, list }: { id: string; project: string | null; list: string | null }) {
  const range = useGlobalRange()
  const [nonce, setNonce] = useState(0)
  const setRange = (r: TimeRange) => navigate(`${location.pathname}?${withRange(location.search, r)}`)
  useTimeControl(range, setRange)
  useRefreshControl(() => setNonce((n) => n + 1))
  const query = withRange('', range)
  const res = useAsync(project ? `${project}|${id}|${query}|${nonce}` : null, (signal) => api<IssueResponse>(withProject(`/issues/${id}?${query}`, project!), { signal }))
  const missing = res.error instanceof ApiError && res.error.code === 'not_found'
  return (
    <>
      <PageTitle>
        <span className="flex min-w-0 items-center gap-2">
          <a href={issuesHref({ project: list })} onClick={onLinkClick} className="link link-hover text-muted font-normal">
            Issues
          </a>
          <span className="text-muted" aria-hidden>
            /
          </span>
          <span className="max-w-[70ch] truncate" title={res.data?.issue.title}>
            {res.data?.issue.title ?? (missing ? 'Not found' : id.slice(0, 8))}
          </span>
        </span>
      </PageTitle>
      {missing ? (
        <NotFound list={list} onRetry={res.reload} />
      ) : res.error ? (
        <ErrorState error={res.error} onRetry={res.reload} />
      ) : !res.data ? (
        res.loading ? <Loading /> : <Empty>Pick a project.</Empty>
      ) : (
        <Detail data={res.data} loading={res.loading} project={project!} nonce={nonce} onRange={setRange} reload={res.reload} />
      )}
    </>
  )
}

/** "View issue" links here for any error on screen, so this says why one may have none. */
function NotFound({ list, onRetry }: { list: string | null; onRetry(): void }) {
  return (
    <Empty>
      <h2 className="text-base-content font-semibold">No such issue in this project</h2>
      <p className="mt-2">If you came from an error in a log or a trace, one of these is likely:</p>
      <ul className="mt-1 flex max-w-prose list-disc flex-col gap-1 ps-5">
        <li>It has just arrived. An issue shows about 10 seconds after its error: try again.</li>
        <li>It was stored before this houston recorded issues. Those errors are not picked up.</li>
        <li>It is a log line from a trace that also has an exception. The exception has the issue: open it from there.</li>
        <li>It was left out: issues were turned off, or the project was full or very busy.</li>
      </ul>
      <div className="mt-3 flex gap-2">
        <button type="button" className="btn btn-sm btn-primary" onClick={onRetry}>
          Try again
        </button>
        <a className="btn btn-sm" href={issuesHref({ project: list })} onClick={onLinkClick}>
          All issues
        </a>
      </div>
    </Empty>
  )
}

const ACTIONS: Record<IssueStatus, { label: string; pending: string }> = {
  resolved: { label: 'Resolve', pending: 'Resolving…' },
  ignored: { label: 'Ignore', pending: 'Ignoring…' },
  open: { label: 'Reopen', pending: 'Reopening…' },
}

/** What the status means, and what will change it. */
function statusText(i: IssueT, by: string | undefined): ReactNode {
  const reopens = i.version === null ? 'it reopens the next time the error is seen, since it is sent without a version.' : 'it reopens when a new version hits the error.'
  if (i.status === 'ignored') return 'It stays ignored until someone reopens it, and is still counted.'
  if (i.status === 'resolved')
    return (
      <>
        {i.resolvedAt !== null && <span title={at(i.resolvedAt)}>Resolved {formatAgo(i.resolvedAt)}</span>}
        {by && ` by ${by}`}. {i.stillOccurring ? `Seen since${i.version ? ` in ${i.version}` : ''}, which was already known to have it. ` : ''}
        {reopens[0].toUpperCase() + reopens.slice(1)}
      </>
    )
  return (
    <>
      {i.regressed && i.regressedAt !== null && (
        <>
          <span title={at(i.regressedAt)}>Came back {formatAgo(i.regressedAt)}</span> after it was resolved.{' '}
        </>
      )}
      Once resolved, {reopens}
    </>
  )
}

function Detail({ data, loading, project, nonce, onRange, reload }: { data: IssueResponse; loading: boolean; project: string; nonce: number; onRange(r: TimeRange): void; reload(): void }) {
  const me = useSession((s) => s.user)
  const [pending, setPending] = useState<IssueStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  // the answer to a change, shown over the data it changed until newer data is here
  const [patched, setPatched] = useState<{ over: IssueResponse; issue: IssueT } | null>(null)
  const changed = patched?.over === data ? patched.issue : null
  const issue = { ...data.issue, ...changed }
  const by = changed ? me?.email : data.issue.resolvedBy?.email
  const buckets = useMemo(() => issueBuckets(data.buckets, data.window.from, data.window.to), [data])

  async function setStatus(status: IssueStatus) {
    setPending(status)
    setError(null)
    try {
      const r = await api<IssuePatchResponse>(withProject(`/issues/${issue.id}`, project), { method: 'PATCH', body: { status } })
      setPatched({ over: data, issue: r.issue })
      reload()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setPending(null)
    }
  }
  const action = (status: IssueStatus, primary = false) => (
    <button type="button" className={`btn btn-sm ${primary ? 'btn-primary' : ''}`} disabled={pending !== null} onClick={() => setStatus(status)}>
      {pending === status ? ACTIONS[status].pending : ACTIONS[status].label}
    </button>
  )
  return (
    <div className="flex min-h-full flex-col bg-base-100">
      <PageBar>
        <span role="status">
          <IssueStatusBadge status={issue.status} />
        </span>
        <IssueTags issue={issue} />
        <span className="text-muted min-w-0 flex-[1_1_16rem] text-[12px]">{statusText(issue, by)}</span>
        {issue.status === 'open' ? action('resolved', true) : action('open')}
        {issue.status !== 'ignored' && action('ignored')}
      </PageBar>
      {error && (
        <p className="text-error border-b border-base-300 px-3 py-2" role="alert">
          The status was not changed. {error}
        </p>
      )}
      <header className="flex flex-col gap-1 border-b border-base-300 px-3 py-2">
        <h2 className="text-[14px] font-semibold [overflow-wrap:anywhere]">{issue.title}</h2>
        {issue.culprit && <p className="text-muted font-mono text-[12px] [overflow-wrap:anywhere]">{issue.culprit}</p>}
        <dl className="flex flex-wrap gap-x-5 gap-y-0.5 text-[12px]">
          <Fact label="Service">{issue.service}</Fact>
          <Fact label="Environment">{envLabel(issue.env)}</Fact>
          <Fact label="First seen" title={at(issue.firstSeen)}>
            {formatAgo(issue.firstSeen)}
          </Fact>
          <Fact label="Last seen" title={at(issue.lastSeen)}>
            {formatAgo(issue.lastSeen)}
            {issue.version && ` in ${issue.version}`}
          </Fact>
          <Fact label="In this range" title="Estimated">
            {formatCount(data.count)}
          </Fact>
        </dl>
      </header>
      <section className="border-b border-base-300 px-3 pbs-1 pbe-2" aria-label="Occurrences over time">
        {data.count > 0 ? (
          <TimeChart buckets={buckets} from={buckets.starts[0]} to={data.window.to} colorOf={() => ERROR} mode="stacked" height={110} onZoom={onRange} busy={loading} label={`Occurrences over time: about ${formatCount(data.count)}`} />
        ) : (
          <p className="text-muted flex flex-wrap items-center gap-2 py-2">
            Not seen in this time range.
            <a className="btn btn-xs" href={issueHref(issue.id, { project, range: lastSeenRange(issue.lastSeen) })} onClick={onLinkClick}>
              Go to when it was last seen
            </a>
          </p>
        )}
        <p className="text-muted mt-1 text-[12px]">Counts are estimates, kept by the hour: each bar is the larger of the logs and the spans that reported the error.</p>
      </section>
      <div className="issue-split flex-1">
        <div className="min-w-0">
          <TextSection title="Latest message" text={data.issue.message} />
          {data.issue.stack ? <TextSection title="Latest stack trace" text={data.issue.stack} scroll /> : <Section title="Latest stack trace"><p className="text-muted px-3 py-1">{issue.kind === 'log' ? 'An error log without an exception, so there is no stack trace.' : 'The exception was sent without one.'}</p></Section>}
        </div>
        <div className="min-w-0">
          <Samples data={data} project={project} />
          <Versions data={data} />
          <Deploys data={data} project={project} nonce={nonce} />
        </div>
      </div>
    </div>
  )
}

const Fact = ({ label, title, children }: { label: string; title?: string; children: ReactNode }) => (
  <div className="flex min-w-0 gap-1.5" title={title}>
    <dt className="text-muted flex-none">{label}</dt>
    <dd className="font-mono [overflow-wrap:anywhere]">{children}</dd>
  </div>
)

/** Text as it was sent: never parsed, links included. `scroll` keeps the lines whole (a stack). */
function TextSection({ title, text, scroll }: { title: string; text: string; scroll?: boolean }) {
  const [copied, setCopied] = useState(false)
  const copy = () =>
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
      () => {},
    )
  return (
    <Section
      title={title}
      actions={
        <button type="button" className="btn btn-ghost btn-xs" onClick={copy} aria-label={`Copy the ${title.toLowerCase()}`}>
          <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
        </button>
      }
    >
      <pre tabIndex={0} role="region" aria-label={title} className={`max-h-[32rem] overflow-auto px-3 py-1 font-mono text-[12px] leading-relaxed ${scroll ? '' : 'whitespace-pre-wrap [overflow-wrap:anywhere]'}`}>
        {text || '(empty)'}
      </pre>
    </Section>
  )
}

function Samples({ data, project }: { data: IssueResponse; project: string }) {
  return (
    <Section title={`Recent samples (${data.samples.length})`}>
      <div className="max-h-72 overflow-auto">
        <table className="table-dense" aria-label="Recent samples">
          <tbody>
            {data.samples.map((s) => (
              <tr key={s.ts}>
                <td className="font-mono whitespace-nowrap">
                  <a className="link" href={sampleHref(s, data.issue, project)} onClick={onLinkClick} aria-label={`${s.traceId ? 'Trace' : 'Errors around'} ${at(s.ts)}`}>
                    {at(s.ts)}
                  </a>
                </td>
                <td className="text-muted">{s.traceId ? 'trace' : 'Explorer, around then'}</td>
                <td className="max-w-32 truncate font-mono" title={s.version ?? undefined}>
                  {s.version}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  )
}

function Versions({ data }: { data: IssueResponse }) {
  return (
    <Section title={`Versions (${data.versions.length})`}>
      {!data.versions.length ? (
        <p className="text-muted px-3 py-1">Sent without a version (service.version), so any new occurrence reopens it once resolved.</p>
      ) : (
        <div className="max-h-72 overflow-auto">
          <table className="table-dense" aria-label="Versions">
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col" className="text-end">First seen</th>
                <th scope="col" className="text-end">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {data.versions.map((v) => (
                <tr key={v.version}>
                  <td className="max-w-40 truncate font-mono" title={v.version}>
                    {v.version}
                  </td>
                  <td className="text-muted text-end font-mono whitespace-nowrap" title={at(v.firstSeen)}>
                    {formatAgo(v.firstSeen)}
                  </td>
                  <td className="text-muted text-end font-mono whitespace-nowrap" title={at(v.lastSeen)}>
                    {formatAgo(v.lastSeen)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}

/** Deploys of the service in the range, from Basin: a failure here leaves the rest of the page alone. */
function Deploys({ data, project, nonce }: { data: IssueResponse; project: string; nonce: number }) {
  const { service, env } = data.issue
  const window = data.window
  // to the minute: a reload after a change of status asks nothing new
  const key = JSON.stringify([project, service, env, Math.floor(window.from / 60_000), Math.floor(window.to / 60_000), nonce])
  const r = useAsync(key, (signal) => api<RowsResponse>(withProject('/query', project), { body: deploysQuery({ service, env }, window), signal }))
  const rows = r.data?.rows ?? []
  return (
    <Section
      title="Deploys in this range"
      actions={
        <a className="link text-[12px]" href={eventsHref({ project, name: DEPLOY_EVENT })} onClick={onLinkClick}>
          All deploys
        </a>
      }
    >
      {r.error ? (
        <p className="text-muted px-3 py-1">Couldn’t look them up. {errorText(r.error)}</p>
      ) : !r.data ? (
        <Loading />
      ) : !rows.length ? (
        <p className="text-muted px-3 py-1">
          None recorded for {service}. <code>houston deploy</code> records one.
        </p>
      ) : (
        <div className="max-h-72 overflow-auto">
          <table className="table-dense" aria-label="Deploys">
            <tbody>
              {rows.map((d, i) => {
                const failed = d.severity === 'ERROR'
                return (
                  <tr key={i}>
                    <td className="font-mono whitespace-nowrap">{at(toMs(d.ts))}</td>
                    <td className="max-w-32 truncate font-mono" title={d.service_version == null ? undefined : String(d.service_version)}>
                      {d.service_version == null ? '' : String(d.service_version)}
                    </td>
                    <td className={failed ? 'tone-error' : 'text-muted'}>{failed ? 'failed' : 'succeeded'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}
