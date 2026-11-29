import { useEffect, useState } from 'react'
import { conditionText, formatValue } from '../../shared/monitors'
import { formatAgo, formatTime } from '../../shared/format'
import { StateBadge } from '../components/MonitorParts'
import { Popover } from '../components/Popover'
import { PageHeader, useRefreshControl } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, errorText, withProject } from '../lib/api'
import { useProjectParam } from '../lib/explorer'
import { isMuted, mutedForever, type Monitor } from '../lib/monitors'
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

export function MonitorsTabs({ current, project }: { current: 'monitors' | 'channels'; project: string | null }) {
  const q = project ? `?project=${encodeURIComponent(project)}` : ''
  return (
    <div className="join" role="group" aria-label="Section">
      <a className="btn btn-sm join-item" aria-pressed={current === 'monitors'} href={`/monitors${q}`} onClick={onLinkClick}>
        Monitors
      </a>
      <a className="btn btn-sm join-item" aria-pressed={current === 'channels'} href={`/monitors/channels${q}`} onClick={onLinkClick}>
        Channels
      </a>
    </div>
  )
}

export function Monitors() {
  const project = useProjectParam()
  const tick = useTick(30_000)
  const list = useAsync(project ? `monitors|${project}|${tick}` : null, (signal) => api<{ monitors: Monitor[] }>(withProject('/monitors', project!), { signal }))
  useRefreshControl(list.reload)
  const monitors = list.data?.monitors ?? []
  const firing = monitors.filter((m) => m.enabled && m.status.state === 'firing').length

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Monitors">
        <MonitorsTabs current="monitors" project={project} />
        <a className="btn btn-sm btn-primary" href={`/monitors/new${project ? `?project=${encodeURIComponent(project)}` : ''}`} onClick={onLinkClick}>
          New monitor
        </a>
      </PageHeader>
      {list.data && monitors.length > 0 && (
        <div className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-3 gap-y-0.5 py-1 border-b border-base-300 bg-base-200 px-3 text-[12px]">
          <span>
            <span className="text-base-content font-mono">{monitors.length}</span> monitor{monitors.length === 1 ? '' : 's'}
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
            No monitors in this project yet. Create one here, or from a query in the{' '}
            <a className="link" href={`/explorer?project=${encodeURIComponent(project ?? '')}`} onClick={onLinkClick}>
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
                <tr key={m.id} className="row-select" tabIndex={0} onClick={() => navigate(monitorHref(m, project))} onKeyDown={(e) => e.key === 'Enter' && navigate(monitorHref(m, project))}>
                  <td>
                    <StateBadge state={m.status.state} evaluated={m.status.lastEvalAt !== null} enabled={m.enabled} />
                  </td>
                  <td className="max-w-80 truncate">
                    <a href={monitorHref(m, project)} onClick={(e) => (e.stopPropagation(), onLinkClick(e))} className="link link-hover">
                      {m.name}
                    </a>
                  </td>
                  <td className="text-muted max-w-96 truncate font-mono text-[12px]">{conditionText(m)}</td>
                  <td className="text-end font-mono">{formatValue(m.agg, m.status.lastValue)}</td>
                  <td className="font-mono text-[12px]" title={m.status.lastEvalAt ? formatTime(m.status.lastEvalAt, { date: true }) : undefined}>
                    {m.status.lastEvalAt ? formatAgo(m.status.lastEvalAt) : '–'}
                  </td>
                  <td className="text-end" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                    <MuteButton monitor={m} project={project} onChange={list.reload} />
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
