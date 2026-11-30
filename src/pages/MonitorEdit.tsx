import { useEffect, useMemo, useState } from 'react'
import { COMPARISON_LABEL, COMPARISONS, DEFAULT_INTERVAL_MS, DEFAULT_WINDOW_MS, formatValue, formatWindow, INTERVALS, RENOTIFY, thresholdUnit, WINDOWS, type Comparison, type MonitorSignal } from '../../shared/monitors'
import { formatBytes, formatMs, formatTime } from '../../shared/format'
import { parseField, type AggFn, type Filter } from '../../shared/query/ast'
import { parseState } from '../../shared/query/url'
import { AggControls } from '../components/AggControls'
import { FilterBar } from '../components/FilterBar'
import { MonitorChart, StateBadge } from '../components/MonitorParts'
import { PageHeader } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, ApiError, errorText, withProject } from '../lib/api'
import { useProjectParam } from '../lib/explorer'
import { type ChannelOption, type Monitor, type MonitorSpecInput } from '../lib/monitors'
import type { MonitorSeriesResponse, MonitorTestResponse } from '../../shared/query/responses'
import { navigate, onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'

type Draft = {
  name: string
  signal: MonitorSignal
  filters: Filter[]
  search: string
  agg: { fn: AggFn; field?: string }
  groupBy: string[]
  op: Comparison
  threshold: string
  recovery: string
  windowMs: number
  intervalMs: number
  renotifyMs: number | null
  enabled: boolean
  channelIds: string[]
}

const HOURS = [1, 3, 6, 24]

/** A number in the threshold's unit → the stored value; blank → null; anything else NaN. */
const fromText = (text: string, scale: number) => (text.trim() === '' ? null : Number.isFinite(Number(text)) ? Number(text) * scale : NaN)
const toText = (v: number | null, scale: number) => (v === null ? '' : String(Number((v / scale).toPrecision(6))))

/** A new monitor starts from the URL (the Explorer's "Create monitor" passes its query string). */
function draftFromUrl(search: string): Draft {
  const st = parseState(search, 'logs')
  const agg = st.agg ?? { fn: 'error_ratio' as AggFn }
  return {
    name: '',
    signal: st.signal,
    filters: st.filters,
    search: st.search,
    agg,
    groupBy: st.groupBy.slice(0, 1),
    op: 'gt',
    threshold: agg.fn === 'error_ratio' ? '1' : '',
    recovery: '',
    windowMs: DEFAULT_WINDOW_MS,
    intervalMs: DEFAULT_INTERVAL_MS,
    renotifyMs: null,
    enabled: true,
    channelIds: [],
  }
}

function draftFromMonitor(m: Monitor): Draft {
  const u = thresholdUnit(m.agg)
  return { ...m, search: m.search ?? '', groupBy: m.groupBy ? [m.groupBy] : [], threshold: toText(m.threshold, u.scale), recovery: toText(m.recovery, u.scale), renotifyMs: m.renotifyMs ?? null }
}

/** The spec to send, and what's wrong with the threshold fields (if anything). */
function toSpec(d: Draft): { spec: MonitorSpecInput; problem: string | null } {
  const u = thresholdUnit(d.agg)
  const threshold = fromText(d.threshold, u.scale)
  const recovery = fromText(d.recovery, u.scale)
  const problem = threshold === null || Number.isNaN(threshold) ? 'Enter a threshold.' : Number.isNaN(recovery) ? 'The recovery threshold isn’t a number.' : null
  return {
    spec: {
      name: d.name.trim(),
      signal: d.signal,
      filters: d.filters,
      ...(d.search && { search: d.search }),
      agg: d.agg,
      ...(d.groupBy[0] && { groupBy: d.groupBy[0] }),
      op: d.op,
      threshold: threshold ?? 0,
      recovery: Number.isNaN(recovery) ? null : recovery,
      windowMs: d.windowMs,
      intervalMs: d.intervalMs,
      renotifyMs: d.renotifyMs,
      enabled: d.enabled,
      channelIds: d.channelIds,
    },
    problem,
  }
}

/** `value` after it has stopped changing for `ms`. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return v
}

export function MonitorEdit({ id }: { id?: string }) {
  const project = useProjectParam()
  const existing = useAsync(id && project ? JSON.stringify([project, id]) : null, (signal) => api<{ monitor: Monitor }>(withProject(`/monitors/${id}`, project!), { signal }))
  if (!id) return <Editor key="new" project={project} initial={draftFromUrl(location.search)} />
  if (existing.error)
    return (
      <>
        <PageHeader title="Edit monitor" />
        {existing.error instanceof ApiError && existing.error.status === 404 ? <Empty>No such monitor in this project.</Empty> : <ErrorState error={existing.error} onRetry={existing.reload} />}
      </>
    )
  if (!existing.data) return <PageHeader title="Edit monitor" />
  return <Editor key={id} project={project} monitor={existing.data.monitor} initial={draftFromMonitor(existing.data.monitor)} />
}

function Editor({ project, monitor, initial }: { project: string | null; monitor?: Monitor; initial: Draft }) {
  const [d, setD] = useState<Draft>(initial)
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }))
  const [hours, setHours] = useState(3)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const [tested, setTested] = useState<{ r: MonitorTestResponse } | { error: unknown } | null>(null)
  const channels = useAsync('channels', (signal) => api<{ channels: ChannelOption[] }>('/channels', { signal }))

  const { spec, problem } = toSpec(d)
  const u = thresholdUnit(d.agg)
  // the chart doesn't depend on the threshold, so typing one doesn't re-query
  const chartSpec = useMemo(() => ({ signal: d.signal, filters: d.filters, ...(d.search && { search: d.search }), agg: d.agg, ...(d.groupBy[0] && { groupBy: d.groupBy[0] }), op: d.op, threshold: 0, windowMs: d.windowMs, intervalMs: d.intervalMs }), [d.signal, d.filters, d.search, d.agg, d.groupBy, d.op, d.windowMs, d.intervalMs])
  const chartKey = useDebounced(project ? JSON.stringify([project, chartSpec, hours]) : null, 400)
  const series = useAsync(chartKey, (signal) => api<MonitorSeriesResponse>(withProject('/monitors/series', project!), { body: { spec: JSON.parse(chartKey!)[1], hours: JSON.parse(chartKey!)[2] }, signal }))

  const switchSignal = (signal: MonitorSignal) => {
    if (signal === d.signal) return
    const ok = (f: string) => !!parseField(signal, f)
    set({ signal, filters: d.filters.filter((f) => ok(f.field)), groupBy: d.groupBy.filter(ok), agg: !d.agg.field || ok(d.agg.field) ? d.agg : { fn: 'count' } })
  }

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!project) return
    if (problem) return setError(problem)
    if (!spec.name) return setError('Give the monitor a name.')
    setSaving(true)
    setError(null)
    try {
      const r = monitor
        ? await api<{ monitor: Monitor }>(withProject(`/monitors/${monitor.id}`, project), { method: 'PUT', body: spec })
        : await api<{ monitor: Monitor }>(withProject('/monitors', project), { body: spec })
      navigate(`/monitors/${r.monitor.id}?project=${encodeURIComponent(project)}`)
    } catch (err) {
      setError(err instanceof ApiError && err.detail ? `${errorText(err)} ${err.detail}` : errorText(err))
      setSaving(false)
    }
  }

  async function testNow() {
    if (!project) return
    setTesting(true)
    try {
      setTested({ r: await api<MonitorTestResponse>(withProject('/monitors/test', project), { body: { spec: { ...spec, name: spec.name || 'preview' } } }) })
    } catch (err) {
      setTested({ error: err })
    } finally {
      setTesting(false)
    }
  }

  const back = monitor ? `/monitors/${monitor.id}?project=${encodeURIComponent(project ?? '')}` : `/monitors?project=${encodeURIComponent(project ?? '')}`
  const threshold = spec.threshold
  return (
    // not one big <form>: the FilterBar has its own search form inside, and forms can't nest
    <div className="flex min-h-full flex-col">
      <PageHeader
        title={
          <>
            <a href={`/monitors?project=${encodeURIComponent(project ?? '')}`} onClick={onLinkClick} className="text-muted link link-hover">
              Monitors
            </a>{' '}
            / {monitor ? monitor.name : 'New monitor'}
          </>
        }
      >
        <a className="btn btn-sm btn-ghost" href={back} onClick={onLinkClick}>
          Cancel
        </a>
        <button type="submit" form="monitor-form" className="btn btn-sm btn-primary" disabled={saving || !project}>
          {saving ? 'Saving…' : monitor ? 'Save' : 'Create monitor'}
        </button>
      </PageHeader>
      {error && (
        <p className="text-error border-b border-base-300 bg-base-100 px-4 py-2" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-3 p-4">
        <form id="monitor-form" onSubmit={save}>
        <label className="flex items-center gap-2">
          <span className="w-24 shrink-0 font-medium">Name</span>
          <input className="input input-sm w-96" value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. API error rate" maxLength={120} required />
        </label>
        </form>

        <section className="panel overflow-visible" aria-labelledby="mq">
          <div className="flex h-10 items-center gap-3 border-b border-base-300 px-3">
            <h2 id="mq" className="font-semibold">
              Query
            </h2>
            <div className="join" role="group" aria-label="Signal">
              {(['logs', 'spans'] as const).map((s) => (
                <button key={s} type="button" className="btn btn-xs join-item" aria-pressed={d.signal === s} onClick={() => switchSignal(s)}>
                  {s === 'logs' ? 'Logs' : 'Spans'}
                </button>
              ))}
            </div>
          </div>
          <FilterBar
            project={project}
            signal={d.signal}
            facetWindow="1h"
            rows={[]}
            filters={d.filters}
            onFilters={(filters) => set({ filters })}
            search={d.search}
            onSearch={(search) => set({ search })}
            searchLabel={d.signal === 'logs' ? 'Search messages' : 'Search span names'}
          />
          <AggControls signal={d.signal} agg={d.agg} groupBy={d.groupBy} rows={[]} maxGroups={1} byLabel="per" onChange={(agg, groupBy) => set({ agg, groupBy })} />
        </section>

        <section className="panel p-3" aria-labelledby="mc">
          <h2 id="mc" className="mb-2 font-semibold">
            Condition
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted">Alert when the value is</span>
            <label>
              <span className="sr-only">Comparison</span>
              <select className="select select-sm w-16" value={d.op} onChange={(e) => set({ op: e.target.value as Comparison })}>
                {COMPARISONS.map((op) => (
                  <option key={op} value={op}>
                    {COMPARISON_LABEL[op]}
                  </option>
                ))}
              </select>
            </label>
            <label className="input input-sm w-36">
              <span className="sr-only">Threshold</span>
              <input inputMode="decimal" className="font-mono" value={d.threshold} onChange={(e) => set({ threshold: e.target.value })} aria-invalid={d.threshold.trim() !== '' && !Number.isFinite(Number(d.threshold))} placeholder="threshold" required />
              {u.suffix && <span className="text-muted">{u.suffix}</span>}
            </label>
            <span className="text-muted">over</span>
            <label>
              <span className="sr-only">Window</span>
              <select className="select select-sm w-24" value={d.windowMs} onChange={(e) => set({ windowMs: Number(e.target.value) })}>
                {WINDOWS.map((w) => (
                  <option key={w} value={w}>
                    {formatWindow(w)}
                  </option>
                ))}
              </select>
            </label>
            <span className="text-muted">checked every</span>
            <label>
              <span className="sr-only">Evaluation interval</span>
              <select className="select select-sm w-24" value={d.intervalMs} onChange={(e) => set({ intervalMs: Number(e.target.value) })}>
                {INTERVALS.map((w) => (
                  <option key={w} value={w}>
                    {formatWindow(w)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-muted">Resolve when it gets past</span>
            <label className="input input-sm w-36">
              <span className="sr-only">Recovery threshold</span>
              <input inputMode="decimal" className="font-mono" value={d.recovery} onChange={(e) => set({ recovery: e.target.value })} placeholder="the threshold" />
              {u.suffix && <span className="text-muted">{u.suffix}</span>}
            </label>
            <span className="text-muted">· while firing, remind</span>
            <label>
              <span className="sr-only">Reminder interval</span>
              <select className="select select-sm w-32" value={d.renotifyMs ?? ''} onChange={(e) => set({ renotifyMs: e.target.value ? Number(e.target.value) : null })}>
                <option value="">never</option>
                {RENOTIFY.map((w) => (
                  <option key={w} value={w}>
                    every {formatWindow(w)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="text-muted mt-2 text-[12px]">
            Each check covers the window ending 3 minutes ago, so it only sees data that has landed.{d.groupBy[0] ? ` Each ${d.groupBy[0]} alerts on its own (the worst 20 are checked).` : ''}
          </p>
        </section>

        <section className="panel p-3" aria-labelledby="mp">
          <div className="mb-2 flex items-center gap-2">
            <h2 id="mp" className="font-semibold">
              Preview
            </h2>
            <span className="text-muted text-[12px]">one point per {formatWindow(d.windowMs)} window</span>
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
            <button type="button" className="btn btn-xs" onClick={testNow} disabled={testing || !project || !!problem}>
              {testing ? 'Testing…' : 'Test now'}
            </button>
          </div>
          <MonitorChart series={series} agg={d.agg} groupBy={d.groupBy[0]} threshold={problem ? null : threshold} recovery={spec.recovery ?? null} />
          {tested && <TestLine tested={tested} agg={d.agg} />}
        </section>

        <section className="panel p-3" aria-labelledby="mn">
          <h2 id="mn" className="mb-2 font-semibold">
            Notify
          </h2>
          {channels.loading && !channels.data ? (
            <Loading />
          ) : channels.error ? (
            <ErrorState error={channels.error} onRetry={channels.reload} />
          ) : !channels.data?.channels.length ? (
            <p className="text-muted">
              No channels yet. An admin can add email or Slack channels under{' '}
              <a className="link" href="/monitors/channels" onClick={onLinkClick}>
                Channels
              </a>
              . Without one, the monitor still records its state and events.
            </p>
          ) : (
            <fieldset className="flex flex-wrap gap-x-5 gap-y-1.5">
              <legend className="sr-only">Channels</legend>
              {channels.data.channels.map((ch) => (
                <label key={ch.id} className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    className="checkbox checkbox-xs"
                    checked={d.channelIds.includes(ch.id)}
                    onChange={(e) => set({ channelIds: e.target.checked ? [...d.channelIds, ch.id] : d.channelIds.filter((x) => x !== ch.id) })}
                  />
                  {ch.name} <span className="text-muted">({ch.kind === 'email' ? ch.summary : 'Slack'})</span>
                </label>
              ))}
            </fieldset>
          )}
          <label className="mt-3 flex items-center gap-1.5">
            <input type="checkbox" className="checkbox checkbox-xs" checked={d.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
            Enabled <span className="text-muted">(a disabled monitor isn’t checked)</span>
          </label>
        </section>
      </div>
    </div>
  )
}

function TestLine({ tested, agg }: { tested: { r: MonitorTestResponse } | { error: unknown }; agg: { fn: AggFn; field?: string } }) {
  if ('error' in tested) return <ErrorState error={tested.error} />
  const r = tested.r
  const firing = r.groups.filter((g) => g.state === 'firing')
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-base-300 pt-2" role="status">
      <StateBadge state={r.state} />
      <span>
        value <span className="font-mono">{formatValue(agg, r.value)}</span>
        {r.groups.length > 1 && (
          <>
            {' '}
            (worst of {r.groups.length} groups{firing.length ? `, ${firing.length} over the threshold` : ''}
            {r.truncated ? '; only the worst 20 are checked' : ''})
          </>
        )}
      </span>
      <span className="text-muted font-mono text-[12px]">
        {formatTime(r.window.from, { millis: false })}–{formatTime(r.window.to, { millis: false })} · {formatMs(r.meta.ms)} · {formatBytes(r.meta.bytesScanned)}
      </span>
    </div>
  )
}
