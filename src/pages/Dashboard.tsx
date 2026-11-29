// One dashboard (/dashboards/:id, or a builtin's name: /dashboards/overview). Title: Dashboards / name. The toolbar
// (rendered by the canvas, with its Edit and filters) carries scope (changeable), owner, Rename, Reset to default for
// houston's own or Delete. The project switcher shows the dashboard's scope, read-only; the top bar's time range is
// the dashboard's. The canvas (drizzle-cube) loads lazily in the cube chunk.
import { lazy, Suspense, useEffect, useState } from 'react'
import type { DashboardConfig } from 'drizzle-cube/client'
import { ownerLabel, type CubeItem } from '../../shared/cube-items'
import { formatAgo } from '../../shared/format'
import { PageTitle, useProjectLock } from '../components/PageChrome'
import { ErrorState, Loading } from '../components/States'
import { api, errorText } from '../lib/api'
import { forgetDashboard, getItem, patchItem, rememberDashboard } from '../lib/dashboards'
import { navigate, onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'
import { useTimeRange } from '../store/range'
import { useGlobalRange } from '../lib/explorer'
import { withRange } from '../../shared/query/range'
import type { TimeRange } from '../../shared/query/ast'

const DashboardCanvas = lazy(() => import('../components/DashboardCanvas'))

type Dash = CubeItem<DashboardConfig>

export function Dashboard({ id }: { id: string }) {
  const r = useAsync(`dashboard|${id}`, (signal) => getItem<DashboardConfig>('dashboards', id, signal))
  const [item, setItem] = useState<Dash | null>(null)
  useEffect(() => setItem(r.data ?? null), [r.data])
  useEffect(() => {
    if (item) rememberDashboard(item.builtin ?? item.id)
  }, [item])
  useEffect(() => {
    if (r.error) forgetDashboard(id)
  }, [r.error, id])
  useProjectLock(
    !item
      ? { label: '…', title: 'Loading the dashboard' }
      : item.project
      ? { label: item.project.name, title: `This dashboard covers ${item.project.name} only (its scope, in the toolbar)` }
      : { label: 'All projects', title: 'This dashboard covers every project: filter by project in its toolbar' },
  )
  const range = useGlobalRange()
  const setRange = useTimeRange((s) => s.setRange)
  const onRange = (r: TimeRange) => {
    setRange(r)
    navigate(location.pathname + '?' + withRange(location.search, r))
  }

  if (r.error)
    return (
      <div className="flex h-full flex-col">
        <PageTitle>
          <a href="/dashboards" onClick={onLinkClick} className="link link-hover">
            Dashboards
          </a>
        </PageTitle>
        <ErrorState error={r.error} onRetry={r.reload} />
      </div>
    )
  if (!item) return <Loading />

  const save = async (config: DashboardConfig) => setItem(await patchItem<DashboardConfig>('dashboards', item.id, { config }))
  return (
    <div className="flex h-full flex-col">
      <PageTitle>
        <a href="/dashboards" onClick={onLinkClick} className="text-muted link link-hover font-normal">
          Dashboards
        </a>
        <span className="text-muted" aria-hidden>
          /
        </span>
        <span className="truncate">{item.name}</span>
        {item.builtin && <span className="badge badge-xs badge-primary badge-soft">Default</span>}
      </PageTitle>
      <div className="dash-canvas min-h-0 flex-1 overflow-auto px-3 py-2">
        <Suspense fallback={<Loading label="Loading charts…" />}>
          <DashboardCanvas item={item} range={range} onRange={onRange} onSave={save} actions={<Actions item={item} onChange={setItem} />} />
        </Suspense>
      </div>
    </div>
  )
}

/** Owner and age, scope, Rename, Reset to default or Delete: the right end of the dashboard's toolbar. */
function Actions({ item, onChange }: { item: Dash; onChange(d: Dash): void }) {
  const { projects } = useSession()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<Dash | void>) => {
    setError(null)
    setBusy(true)
    try {
      const d = await fn()
      if (d) onChange(d)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const rename = () => {
    const name = prompt('Rename dashboard', item.name)?.trim()
    if (name && name !== item.name) void run(() => patchItem<DashboardConfig>('dashboards', item.id, { name }))
  }
  const reset = () => {
    if (!confirm(`Put “${item.name}” back as houston ships it? Your changes to it are lost.`)) return
    void run(async () => (await api<{ dashboard: Dash }>(`/dashboards/${item.id}/reset`, { body: {} })).dashboard)
  }
  const remove = () => {
    if (!confirm(`Delete “${item.name}”? Everyone loses it.`)) return
    void run(async () => {
      await api(`/dashboards/${item.id}`, { method: 'DELETE' })
      forgetDashboard(item.id)
      navigate('/dashboards', true)
    })
  }
  return (
    <>
      {error && <span className="text-error text-[12px]">{error}</span>}
      <span className="text-muted text-[12px]" title={item.description ?? undefined}>
        {ownerLabel(item)} · updated {formatAgo(item.updatedAt)}
      </span>
      <label className="flex items-center gap-1.5">
        <span className="text-muted text-[12px]">Scope</span>
        <select
          className="select select-sm w-40"
          value={item.project?.id ?? 'cross'}
          disabled={busy}
          onChange={(e) => run(() => patchItem<DashboardConfig>('dashboards', item.id, { projectId: e.target.value === 'cross' ? null : e.target.value }))}
        >
          <option value="cross">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} only
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="btn btn-sm" onClick={rename} disabled={busy}>
        Rename
      </button>
      {item.builtin ? (
        <button type="button" className="btn btn-sm" onClick={reset} disabled={busy}>
          Reset to default
        </button>
      ) : (
        <button type="button" className="btn btn-sm btn-ghost" onClick={remove} disabled={busy}>
          Delete
        </button>
      )}
    </>
  )
}
