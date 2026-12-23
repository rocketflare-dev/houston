import { useEffect, useState } from 'react'
import { conditionText, firingFirst, formatValue } from '../../shared/monitors'
import { formatAgo, formatTime } from '../../shared/format'
import { ALL_PROJECTS } from '../../shared/project-scope'
import { StateBadge } from '../components/MonitorParts'
import { Popover } from '../components/Popover'
import { PageHeader, useRefreshControl } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, errorText, withProject } from '../lib/api'
import { isMuted, mutedForever, type Monitor, type ProjectMonitor } from '../lib/monitors'
import { useProjectScope } from '../lib/project'
import { navigate, onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'

/** Re-renders every `ms` (relative times, refreshes). */
export function useTick(ms: number) {
  const [n, setN] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setN((x) => x + 1), ms)
    return () => clearInterval(id)
  }, [ms])
  return n
}

export const monitorHref = (m: Pick<Monitor, 'id'>, project: string | null) => `/monitors/${m.id}?project=${encodeURIComponent(project ?? '')}`

/** The list, of one project or of all of them. */
export const monitorsHref = (scope: string | null) => `/monitors?project=${encodeURIComponent(scope ?? '')}`

export function NoMonitor({ list }: { list: string | null }) {
  return (
    <Empty>
      No such monitor in this project.
      {list === ALL_PROJECTS && (
        <>
          {' '}
          <a className="link" href={monitorsHref(list)} onClick={onLinkClick}>
            Monitors of all projects
          </a>
        </>
      )}
    </Empty>
  )
}

/** Monitors of one project, by name, or of every one, firing first. */
export function Monitors() {
  const project = useProjectScope()
  // keyed: one project's list never shows under another's name
  return <MonitorList key={project} project={project} />
}

function MonitorList({ project }: { project: string | null }) {
  const all = project === ALL_PROJECTS
  const tick = useTick(30_000)
  const list = useAsync(project ? `monitors|${project}|${tick}` : null, (signal) => api<{ monitors: ProjectMonitor[] }>(withProject('/monitors', project!), { signal }))
  useRefreshControl(list.reload)
  const listed = list.data?.monitors ?? []
  const monitors = all ? firingFirst(listed) : listed
  const firing = monitors.filter((m) => m.enabled && m.status.state === 'firing').length

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Monitors">
        <a className="btn btn-sm btn-primary" href={`/monitors/new${project && !all ? `?project=${encodeURIComponent(project)}` : ''}`} onClick={onLinkClick}>
          New monitor
        </a>
      </PageHeader>
      {list.data && monitors.length > 0 && (
        <div className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-3 gap-y-0.5 py-1 border-b border-base-300 bg-base-200 px-3 text-[12px]">
          <span>
            <span className="text-base-content font-mono">{monitors.length}</span> monitor{monitors.length === 1 ? '' : 's'}
            {all && ' in all projects'}
          </span>
          {firing > 0 && <span className="tone-error">{firing} firing</span>}
          <span className="ms-auto">Checked every minute or so; each check covers a window ending 3 minutes ago.</span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto bg-base-100">
        {list.error ? (
          <ErrorState error={list.error} onRetry={list.reload} />
        ) : !list.data ? (
          list.loading ? <Loading /> : <Empty>Pick a project.</Empty>
        ) : !monitors.length ? (
          <Empty>
            No monitors in {all ? 'any' : 'this'} project yet. Create one here, or from a query in the{' '}
            <a className="link" href={all ? '/explorer' : `/explorer?project=${encodeURIComponent(project ?? '')}`} onClick={onLinkClick}>
              Explorer
            </a>{' '}
            (Create monitor).
          </Empty>
        ) : (
          <table className="table-dense" aria-label="Monitors">
            <thead>
              <tr>
                <th scope="col" className="w-28">
                  State
                </th>
                <th scope="col">Name</th>
                {all && <th scope="col">Project</th>}
                <th scope="col">Condition</th>
                <th scope="col" className="w-28 text-end">
                  Last value
                </th>
                <th scope="col" className="w-28">
                  Checked
                </th>
                <th scope="col" className="w-36" />
              </tr>
            </thead>
            <tbody>
              {monitors.map((m) => (
                <tr key={m.id} className="row-select" tabIndex={0} onClick={() => navigate(monitorHref(m, m.project.slug))} onKeyDown={(e) => e.key === 'Enter' && navigate(monitorHref(m, m.project.slug))}>
                  <td>
                    <StateBadge state={m.status.state} evaluated={m.status.lastEvalAt !== null} enabled={m.enabled} />
                  </td>
                  <td className="max-w-80 truncate">
                    <a href={monitorHref(m, m.project.slug)} onClick={(e) => (e.stopPropagation(), onLinkClick(e))} className="link link-hover">
                      {m.name}
                    </a>
                  </td>
                  {all && (
                    <td className="max-w-40 truncate">
                      <a href={monitorsHref(m.project.slug)} onClick={(e) => (e.stopPropagation(), onLinkClick(e))} className="link link-hover" title={`Only ${m.project.name}`}>
                        {m.project.name}
                      </a>
                    </td>
                  )}
                  <td className="text-muted max-w-96 truncate font-mono text-[12px]">{conditionText(m)}</td>
                  <td className="text-end font-mono">{formatValue(m.agg, m.status.lastValue)}</td>
                  <td className="font-mono text-[12px]" title={m.status.lastEvalAt ? formatTime(m.status.lastEvalAt, { date: true }) : undefined}>
                    {m.status.lastEvalAt ? formatAgo(m.status.lastEvalAt) : '–'}
                  </td>
                  <td className="text-end" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                    <MuteButton monitor={m} project={m.project.slug} onChange={list.reload} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

const MUTES = [
  { label: '1 hour', ms: 3_600_000 },
  { label: '4 hours', ms: 4 * 3_600_000 },
  { label: '1 day', ms: 86_400_000 },
  { label: '1 week', ms: 7 * 86_400_000 },
  { label: 'Until unmuted', ms: undefined },
]

/** Muted: the time it ends and Unmute. Otherwise a menu of mute lengths. */
export function MuteButton({ monitor, project, onChange, size = 'xs' }: { monitor: Monitor; project: string | null; onChange(): void; size?: 'xs' | 'sm' }) {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const muted = isMuted(monitor)
  const call = async (path: string, body: unknown) => {
    if (!project) return
    setError(null)
    try {
      await api(withProject(`/monitors/${monitor.id}/${path}`, project), { body })
      setOpen(false)
      onChange()
    } catch (e) {
      setError(errorText(e))
    }
  }
  if (muted)
    return (
      <span className="inline-flex items-center gap-2">
        <span className="text-muted text-[12px]">{mutedForever(monitor) ? 'Muted' : `Muted until ${formatTime(monitor.mutedUntil!, { millis: false })}`}</span>
        <button type="button" className={`btn btn-${size}`} onClick={() => call('unmute', {})}>
          Unmute
        </button>
        {error && <span className="text-error">{error}</span>}
      </span>
    )
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      label="Mute notifications"
      align="end"
      className="w-48"
      trigger={(p) => (
        <button type="button" className={`btn btn-ghost btn-${size}`} onClick={() => setOpen(!open)} {...p}>
          Mute…
        </button>
      )}
    >
      <p className="text-muted mb-1.5 text-[12px]">No notifications for:</p>
      <ul className="flex flex-col">
        {MUTES.map((x) => (
          <li key={x.label}>
            <button type="button" className="btn btn-ghost btn-xs w-full justify-start" onClick={() => call('mute', x.ms === undefined ? {} : { forMs: x.ms })}>
              {x.label}
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="text-error mt-1">{error}</p>}
    </Popover>
  )
}
