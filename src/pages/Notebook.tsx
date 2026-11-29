// One notebook (/notebooks/:id): title Notebooks / name; the toolbar carries owner, scope (changeable), Rename and
// Delete. The project switcher shows the notebook's scope, read-only; the top bar's time range is the window the agent
// reads and the charts show. `?ask=<question>` (Home's ask box) is sent once, then dropped from the URL. "Save as
// dashboard" creates a dashboard with the notebook's scope and opens it. The notebook (drizzle-cube) loads lazily.
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { NotebookConfig } from 'drizzle-cube/client'
import { ownerLabel, type CubeItem } from '../../shared/cube-items'
import { formatAgo } from '../../shared/format'
import { withRange } from '../../shared/query/range'
import type { TimeRange } from '../../shared/query/ast'
import { PageBar, PageTitle, useProjectLock, useTimeControl } from '../components/PageChrome'
import { ErrorState, Loading } from '../components/States'
import type { DashboardDraft } from '../components/NotebookCanvas'
import { api, errorText } from '../lib/api'
import { createItem, getItem, itemHref, patchItem } from '../lib/dashboards'
import { useGlobalRange } from '../lib/explorer'
import { navigate, onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'
import { useTimeRange } from '../store/range'

const NotebookCanvas = lazy(() => import('../components/NotebookCanvas'))

type Nb = CubeItem<NotebookConfig>

/** `?ask=` once: read on the first render, then removed from the URL (replace) so a reload doesn't ask again. */
function useAskParam(): string | undefined {
  const [ask] = useState(() => new URLSearchParams(location.search).get('ask')?.trim() || undefined)
  useEffect(() => {
    const q = new URLSearchParams(location.search)
    if (!q.has('ask')) return
    q.delete('ask')
    navigate(location.pathname + (q.size ? `?${q}` : ''), true)
  }, [])
  return ask
}

export function Notebook({ id }: { id: string }) {
  const r = useAsync(`notebook|${id}`, (signal) => getItem<NotebookConfig>('notebooks', id, signal))
  const [item, setItem] = useState<Nb | null>(null)
  useEffect(() => setItem(r.data ?? null), [r.data])
  const ask = useAskParam()
  // the question goes to the first mount only: a later one (another range or scope) starts from the saved config
  const [prompt, setPrompt] = useState(ask)
  useEffect(() => {
    if (!prompt || !item) return
    const t = setTimeout(() => setPrompt(undefined), 2000)
    return () => clearTimeout(t)
  }, [prompt, item])
  useProjectLock(
    !item
      ? { label: '…', title: 'Loading the notebook' }
      : item.project
        ? { label: item.project.name, title: `This notebook covers ${item.project.name} only (its scope, in the toolbar)` }
        : { label: 'All projects', title: 'This notebook covers every project' },
  )
  const range = useGlobalRange()
  const setRange = useTimeRange((s) => s.setRange)
  useTimeControl(item ? range : null, (next: TimeRange) => {
    setRange(next)
    navigate(location.pathname + '?' + withRange(location.search, next))
  })
  const latest = useRef<Nb | null>(null)
  latest.current = item

  if (r.error)
    return (
      <div className="flex h-full flex-col">
        <PageTitle>
          <a href="/notebooks" onClick={onLinkClick} className="link link-hover">
            Notebooks
          </a>
        </PageTitle>
        <ErrorState error={r.error} onRetry={r.reload} />
      </div>
    )
  if (!item) return <Loading />

  // keep the saved config: the notebook re-mounts from it (another range or scope)
  const save = async (config: NotebookConfig) => {
    const cur = latest.current
    if (cur) setItem(await patchItem<NotebookConfig>('notebooks', cur.id, { config }))
  }
  const toDashboard = async (d: DashboardDraft) => {
    const cur = latest.current ?? item
    const dash = await createItem('dashboards', { name: d.title.trim().slice(0, 200) || cur.name, projectId: cur.project?.id ?? null, config: d.dashboardConfig })
    if (d.description) await patchItem('dashboards', dash.id, { description: d.description.slice(0, 500) }).catch(() => {})
    navigate(itemHref('dashboards', dash.id))
  }
  return (
    <div className="flex h-full flex-col">
      <PageTitle>
        <a href="/notebooks" onClick={onLinkClick} className="text-muted link link-hover font-normal">
          Notebooks
        </a>
        <span className="text-muted" aria-hidden>
          /
        </span>
        <span className="truncate">{item.name}</span>
      </PageTitle>
      <PageBar>
        <span className="text-muted text-[12px]">The agent reads the top bar’s time range; change it there.</span>
        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          <Actions item={item} onChange={setItem} />
        </div>
      </PageBar>
      <div className="notebook-canvas min-h-0 flex-1">
        <Suspense fallback={<Loading label="Loading the notebook…" />}>
          <NotebookCanvas item={item} range={range} prompt={prompt} onSave={save} onDashboard={(d) => void toDashboard(d).catch((e) => alert(errorText(e)))} />
        </Suspense>
      </div>
    </div>
  )
}

/** Owner and age, scope, Rename, Delete. */
function Actions({ item, onChange }: { item: Nb; onChange(n: Nb): void }) {
  const { projects } = useSession()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<Nb | void>) => {
    setError(null)
    setBusy(true)
    try {
      const n = await fn()
      if (n) onChange(n)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const rename = () => {
    const name = prompt('Rename notebook', item.name)?.trim()
    if (name && name !== item.name) void run(() => patchItem<NotebookConfig>('notebooks', item.id, { name }))
  }
  const remove = () => {
    if (!confirm(`Delete “${item.name}”? Everyone loses it.`)) return
    void run(async () => {
      await api(`/notebooks/${item.id}`, { method: 'DELETE' })
      navigate('/notebooks', true)
    })
  }
  return (
    <>
      {error && <span className="text-error text-[12px]">{error}</span>}
      <span className="text-muted text-[12px]">
        {ownerLabel(item)} · updated {formatAgo(item.updatedAt)}
      </span>
      <label className="flex items-center gap-1.5">
        <span className="text-muted text-[12px]">Scope</span>
        <select
          className="select select-sm w-40"
          value={item.project?.id ?? 'cross'}
          disabled={busy}
          onChange={(e) => run(() => patchItem<NotebookConfig>('notebooks', item.id, { projectId: e.target.value === 'cross' ? null : e.target.value }))}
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
      <button type="button" className="btn btn-sm btn-ghost" onClick={remove} disabled={busy}>
        Delete
      </button>
    </>
  )
}
