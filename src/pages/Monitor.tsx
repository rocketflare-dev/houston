import { useState } from 'react'
import { conditionText, explorerPath, formatValue, formatWindow, type MonitorStateName } from '../../shared/monitors'
import { formatAgo, formatTime } from '../../shared/format'
import { MonitorChart, StateBadge } from '../components/MonitorParts'
import { PageHeader, useRefreshControl } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, ApiError, errorText, withProject } from '../lib/api'
import { useProjectParam } from '../lib/explorer'
import { isMuted, specOf, type AlertEvent, type ChannelOption, type Monitor as MonitorT, type MonitorGroup } from '../lib/monitors'
import type { MonitorSeriesResponse, MonitorTestResponse } from '../../shared/query/responses'
import { navigate, onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { MuteButton, useTick } from './Monitors'

const HOURS = [1, 3, 6, 24]
const NOTICE: Record<string, string> = { firing: 'alert sent', resolved: 'resolved notice sent', no_data: 'no-data notice sent', renotify: 'reminder sent' }

export function Monitor({ id }: { id: string }) {
  const project = useProjectParam()
  const tick = useTick(30_000)
  const [hours, setHours] = useState(3)
  const [testing, setTesting] = useState(false)
  const [tested, setTested] = useState<{ r: MonitorTestResponse } | { error: unknown } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const base = project ? `/monitors/${id}` : null
  const data = useAsync(base ? `${project}|${id}|${tick}` : null, (signal) => api<{ monitor: MonitorT; groups: MonitorGroup[] }>(withProject(base!, project!), { signal }))
  useRefreshControl(data.reload)
  const events = useAsync(base ? `${project}|${id}|events|${tick}` : null, (signal) => api<{ events: AlertEvent[] }>(withProject(`${base}/events?limit=100`, project!), { signal }))
  const series = useAsync(base ? `${project}|${id}|series|${hours}|${data.data?.monitor.updatedAt ?? 0}` : null, (signal) => api<MonitorSeriesResponse>(withProject(`${base}/series?hours=${hours}`, project!), { signal }))
  const channels = useAsync('channels', (signal) => api<{ channels: ChannelOption[] }>('/channels', { signal }))

  const reload = () => {
    data.reload()
    events.reload()
  }
  if (data.error)
    return (
      <>
        <PageHeader title="Monitor" />
        {data.error instanceof ApiError && data.error.status === 404 ? <Empty>No such monitor in this project.</Empty> : <ErrorState error={data.error} onRetry={data.reload} />}
      </>
    )
  if (!data.data)
    return (
      <>
        <PageHeader title="Monitor" />
        <Loading />
      </>
    )
  const { monitor: m, groups } = data.data
  const s = m.status
  const q = `?project=${encodeURIComponent(project ?? '')}`
  const names = new Map((channels.data?.channels ?? []).map((c) => [c.id, c]))

  async function testNow() {
    setTesting(true)
    try {
      setTested({ r: await api<MonitorTestResponse>(withProject(`/monitors/${m.id}/test`, project!), { body: {} }) })
    } catch (e) {
      setTested({ error: e })
    } finally {
      setTesting(false)
    }
  }
  async function toggle() {
    setError(null)
    try {
      await api(withProject(`/monitors/${m.id}`, project!), { method: 'PUT', body: { ...specOf(m), enabled: !m.enabled } })
      reload()
    } catch (e) {
      setError(errorText(e))
    }
  }
  async function remove() {
    if (!confirm(`Delete the monitor “${m.name}” and its history?`)) return
    try {
      await api(withProject(`/monitors/${m.id}`, project!), { method: 'DELETE' })
      navigate('/monitors' + q)
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        title={
          <>
            <a href={'/monitors' + q} onClick={onLinkClick} className="text-muted link link-hover">
              Monitors
            </a>{' '}
            / {m.name}
          </>
        }
      >
        <button type="button" className="btn btn-sm" onClick={testNow} disabled={testing}>
          {testing ? 'Testing…' : 'Test now'}
        </button>
        <a className="btn btn-sm" href={explorerPath(m, { last: '1h' }, project ?? undefined)} onClick={onLinkClick}>
          Open in Explorer
        </a>
        <MuteButton monitor={m} project={project} onChange={reload} size="sm" />
        <button type="button" className="btn btn-sm" onClick={toggle}>
          {m.enabled ? 'Disable' : 'Enable'}
        </button>
        <a className="btn btn-sm" href={`/monitors/${m.id}/edit${q}`} onClick={onLinkClick}>
          Edit
        </a>
        <button type="button" className="btn btn-sm btn-ghost text-error" onClick={remove}>
          Delete
        </button>
      </PageHeader>
      {error && (
        <p className="text-error border-b border-base-300 bg-base-100 px-4 py-2" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-3 p-4">
        <section className="panel p-3" aria-label="Status">
          <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
            <div className="flex items-baseline gap-2">
              <StateBadge state={s.state} evaluated={s.lastEvalAt !== null} enabled={m.enabled} />
              {s.lastEvalAt !== null && <span className="text-muted text-[12px]">since {formatAgo(s.since)}</span>}
            </div>
            <div>
              <span className="text-muted">Value </span>
              <span className="font-mono text-[15px]">{formatValue(m.agg, s.lastValue)}</span>
            </div>
            <div className="font-mono text-[12px]">{conditionText(m)}</div>
            {isMuted(m) && <span className="tone-warning text-[12px]">Notifications muted</span>}
          </div>
          <dl className="mt-3 grid grid-cols-[9rem_1fr] gap-y-1 text-[12px]">
            <dt className="text-muted">Last check</dt>
            <dd className="font-mono">
              {s.lastEvalAt ? `${formatTime(s.lastEvalAt, { date: true, millis: false })} (${formatAgo(s.lastEvalAt)})` : 'not yet'}
              {s.windowFrom !== null && s.windowTo !== null && (
                <span className="text-muted">
                  {' '}
                  · window {formatTime(s.windowFrom, { millis: false })}–{formatTime(s.windowTo, { millis: false })}
                </span>
              )}
            </dd>
            <dt className="text-muted">Next check</dt>
            <dd className="font-mono">{!m.enabled ? 'disabled' : s.nextEvalAt <= Date.now() ? 'due (the next cron run)' : `${formatTime(s.nextEvalAt, { millis: false })} (${formatAgo(s.nextEvalAt)})`} · every {formatWindow(m.intervalMs)}</dd>
            {m.recovery !== null && (
              <>
                <dt className="text-muted">Resolves</dt>
                <dd className="font-mono">past {formatValue(m.agg, m.recovery)}</dd>
              </>
            )}
            <dt className="text-muted">Notifies</dt>
            <dd>
              {m.channelIds.length ? m.channelIds.map((c) => names.get(c)?.name ?? c).join(', ') : <span className="text-muted">no channels (state and events only)</span>}
              {m.renotifyMs && <span className="text-muted"> · reminds every {formatWindow(m.renotifyMs)} while firing</span>}
            </dd>
            {s.lastError && (
              <>
                <dt className="text-muted">Last error</dt>
                <dd className="text-error font-mono break-words">
                  {s.lastError} ({s.errors} in a row)
                </dd>
              </>
            )}
          </dl>
          {tested && <TestResultLine tested={tested} m={m} />}
        </section>

        <section className="panel p-3" aria-labelledby="mv">
          <div className="mb-2 flex items-center gap-2">
            <h2 id="mv" className="font-semibold">
              Value
            </h2>
            <span className="text-muted text-[12px]">one point per {formatWindow(m.windowMs)} window</span>
            <label className="ms-auto flex items-center gap-1.5">
              <span className="text-muted">Last</span>
              <select className="select select-xs w-20" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                {HOURS.map((h) => (
                  <option key={h} value={h}>
                    {h}h
                  </option>
                ))}
              </select>
            </label>
          </div>
          <MonitorChart series={series} agg={m.agg} groupBy={m.groupBy} threshold={m.threshold} recovery={m.recovery} />
        </section>

        {m.groupBy && (
          <section className="panel overflow-x-auto" aria-labelledby="mg">
            <h2 id="mg" className="flex h-9 items-center border-b border-base-300 px-3 font-semibold">
              Per {m.groupBy}
            </h2>
            {!groups.length ? (
              <Empty>No groups yet.</Empty>
            ) : (
              <table className="table-dense" aria-labelledby="mg">
                <thead>
                  <tr>
                    <th scope="col" className="w-28">
                      State
                    </th>
                    <th scope="col">{m.groupBy}</th>
                    <th scope="col" className="w-28 text-end">
                      Value
                    </th>
                    <th scope="col" className="w-32">
                      Since
                    </th>
                    <th scope="col" className="w-32" />
                  </tr>
                </thead>
                <tbody>
                  {[...groups].sort((a, b) => rank(b.state) - rank(a.state) || a.key.localeCompare(b.key)).map((g) => (
                    <tr key={g.key}>
                      <td>
                        <StateBadge state={g.state} />
                      </td>
                      <td className={`max-w-96 truncate font-mono text-[12px] ${g.key === '' ? 'text-muted' : ''}`}>{g.key === '' ? '(none)' : g.key}</td>
                      <td className="text-end font-mono">{formatValue(m.agg, g.value)}</td>
                      <td className="font-mono text-[12px]">{formatAgo(g.since)}</td>
                      <td className="text-end">
                        <a className="link link-hover text-[12px]" href={explorerPath(m, { last: '1h' }, project ?? undefined, g.key)} onClick={onLinkClick}>
                          Explorer
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}

        <section className="panel overflow-x-auto" aria-labelledby="me">
          <h2 id="me" className="flex h-9 items-center border-b border-base-300 px-3 font-semibold">
            Events
          </h2>
          {events.error ? (
            <ErrorState error={events.error} onRetry={events.reload} />
          ) : !events.data ? (
            <Loading />
          ) : !events.data.events.length ? (
            <Empty>No state changes yet.</Empty>
          ) : (
            <table className="table-dense" aria-labelledby="me">
              <thead>
                <tr>
                  <th scope="col" className="w-44">
                    Time
                  </th>
                  {m.groupBy && <th scope="col">{m.groupBy}</th>}
                  <th scope="col" className="w-52">
                    Change
                  </th>
                  <th scope="col" className="w-28 text-end">
                    Value
                  </th>
                  <th scope="col" className="w-28 text-end">
                    Threshold
                  </th>
                  <th scope="col">Window</th>
                  <th scope="col">Notification</th>
                </tr>
              </thead>
              <tbody>
                {events.data.events.map((e) => (
                  <tr key={e.id}>
                    <td className="font-mono text-[12px]">{formatTime(e.at, { date: true, millis: false })}</td>
                    {m.groupBy && <td className="max-w-64 truncate font-mono text-[12px]">{e.group === null ? <span className="text-muted">monitor</span> : e.group === '' ? '(none)' : e.group}</td>}
                    <td>
                      <span className="inline-flex items-center gap-1.5">
                        {e.from ? <StateBadge state={e.from} /> : <span className="text-muted text-[12px]">new</span>}
                        <span className="text-muted" aria-label="to">
                          →
                        </span>
                        <StateBadge state={e.to} />
                      </span>
                    </td>
                    <td className="text-end font-mono">{formatValue(m.agg, e.value)}</td>
                    <td className="text-muted text-end font-mono">{formatValue(m.agg, e.threshold)}</td>
                    <td className="text-muted font-mono text-[12px]">
                      {formatTime(e.windowFrom, { millis: false })}–{formatTime(e.windowTo, { millis: false })}
                    </td>
                    <td className="text-[12px]">{e.error ? <span className="text-error font-mono break-words">{e.error}</span> : e.notice ? NOTICE[e.notice] ?? e.notice : <span className="text-muted">–</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  )
}

const RANK: Record<string, number> = { firing: 3, no_data: 2, resolved: 1, ok: 0 }
const rank = (s: MonitorStateName) => RANK[s] ?? 0

function TestResultLine({ tested, m }: { tested: { r: MonitorTestResponse } | { error: unknown }; m: MonitorT }) {
  if ('error' in tested) return <ErrorState error={tested.error} />
  const r = tested.r
  const changes = r.transitions.filter((t) => t.from !== t.to)
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-base-300 pt-2" role="status">
      <span className="text-muted">Test now:</span>
      <span>
        value <span className="font-mono">{formatValue(m.agg, r.value)}</span>
      </span>
      <span className="text-muted">the next check would read</span>
      <StateBadge state={r.state} />
      <span className="text-muted">
        {changes.length ? `${changes.length} change${changes.length > 1 ? 's' : ''}` : 'no change'}
        {r.notices ? `, ${r.notices} notification${r.notices > 1 ? 's' : ''}` : ''} (nothing is saved or sent)
      </span>
    </div>
  )
}
