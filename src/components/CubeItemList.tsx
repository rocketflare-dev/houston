// The list page for dashboards and notebooks: houston's own (Default) first, then Mine and Others (with the creator),
// a scope filter (All / This project / Cross-project; "This project" follows the switcher, and is off with every project selected) and New (name + scope).
import { useState } from 'react'
import { ownerLabel, type CubeItemSummary } from '../../shared/cube-items'
import { formatAgo, formatTime } from '../../shared/format'
import { ALL_PROJECTS } from '../../shared/project-scope'
import { api, errorText } from '../lib/api'
import { createItem, itemHref, type ItemKind, type Lists } from '../lib/dashboards'
import { useProjectScope } from '../lib/project'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'
import { Popover } from './Popover'
import { PageHeader } from './PageChrome'
import { Empty, ErrorState, Loading } from './States'

type Scope = 'all' | 'project' | 'cross'
const SCOPES: { id: Scope; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'project', label: 'This project' },
  { id: 'cross', label: 'Cross-project' },
]
const NOUN: Record<ItemKind, [string, string]> = { dashboards: ['dashboard', 'Dashboards'], notebooks: ['notebook', 'Notebooks'] }

export function ScopeBadge({ item }: { item: Pick<CubeItemSummary, 'project'> }) {
  return item.project ? (
    <span className="badge badge-sm badge-outline max-w-48 truncate" title={`Project ${item.project.slug}: shows this project only`}>
      {item.project.name}
    </span>
  ) : (
    <span className="badge badge-sm badge-ghost" title="Covers every project">
      All projects
    </span>
  )
}

function ItemTable({ kind, items, owner, label }: { kind: ItemKind; items: CubeItemSummary[]; owner: boolean; label: string }) {
  return (
    <table className="table-dense" aria-label={label}>
      <thead>
        <tr>
          <th scope="col">Name</th>
          <th scope="col" className="w-48">
            Scope
          </th>
          {owner && (
            <th scope="col" className="w-56">
              Owner
            </th>
          )}
          <th scope="col" className="w-28">
            Updated
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.id} className="row-select" tabIndex={0} onClick={() => navigate(itemHref(kind, i.id))} onKeyDown={(e) => e.key === 'Enter' && navigate(itemHref(kind, i.id))}>
            <td className="max-w-0">
              <div className="flex min-w-0 items-baseline gap-2">
                <a href={itemHref(kind, i.id)} onClick={(e) => (e.stopPropagation(), onLinkClick(e))} className="link link-hover truncate font-medium">
                  {i.name}
                </a>
                {i.builtin && <span className="badge badge-xs badge-primary badge-soft">Default</span>}
                {i.description && <span className="text-muted truncate text-[12px]">{i.description}</span>}
              </div>
            </td>
            <td>
              <ScopeBadge item={i} />
            </td>
            {owner && <td className="truncate font-mono text-[12px]">{ownerLabel(i)}</td>}
            <td className="font-mono text-[12px]" title={formatTime(i.updatedAt, { date: true })}>
              {formatAgo(i.updatedAt)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="flex flex-col">
      <h2 className="text-muted flex items-center gap-2 border-b border-base-300 bg-base-200 px-3 py-1 text-[11px] font-medium uppercase tracking-wide">
        {title}
        {count !== undefined && <span className="font-mono normal-case">{count}</span>}
      </h2>
      {children}
    </section>
  )
}

/** "New": a name and a scope (default the switcher's: a project, or every one), then opens the new item. */
function NewItem({ kind, project, all }: { kind: ItemKind; project: string | null; all: boolean }) {
  const { projects } = useSession()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<string>('')
  const [error, setError] = useState<string | null>(null)
  const current = projects.find((p) => p.slug === project)
  const chosen = scope || (all ? 'cross' : (current?.id ?? ''))
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    try {
      const item = await createItem(kind, { name: name.trim(), projectId: chosen === 'cross' ? null : chosen || null })
      setOpen(false)
      navigate(itemHref(kind, item.id))
    } catch (err) {
      setError(errorText(err))
    }
  }
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      label={`New ${NOUN[kind][0]}`}
      align="end"
      className="w-80"
      trigger={(p) => (
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setOpen(!open)} {...p}>
          New {NOUN[kind][0]}
        </button>
      )}
    >
      <form className="flex flex-col gap-2" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[12px]">Name</span>
          <input className="input input-sm w-full" value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} autoFocus />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[12px]">Scope</span>
          <select className="select select-sm w-full" value={chosen} onChange={(e) => setScope(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} only
              </option>
            ))}
            <option value="cross">All projects</option>
          </select>
        </label>
        {error && <p className="text-error text-[12px]">{error}</p>}
        <button type="submit" className="btn btn-sm btn-primary self-end" disabled={!name.trim()}>
          Create
        </button>
      </form>
    </Popover>
  )
}

export function CubeItemList({ kind }: { kind: ItemKind }) {
  const selected = useProjectScope()
  const every = selected === ALL_PROJECTS
  const project = every ? null : selected
  const search = useSearch()
  const raw = new URLSearchParams(search).get('scope')
  const scope: Scope = (raw === 'project' && !every) || raw === 'cross' ? raw : 'all'
  const setScope = (s: Scope) => {
    const p = new URLSearchParams(location.search)
    if (s === 'all') p.delete('scope')
    else p.set('scope', s)
    navigate(`${location.pathname}?${p}`, true)
  }
  const query = scope === 'all' ? '' : scope === 'cross' ? '?scope=cross' : project ? `?scope=project&project=${encodeURIComponent(project)}` : null
  const list = useAsync(query === null ? null : `${kind}${query}`, (signal) => api<Lists>(`/${kind}${query}`, { signal }))
  const builtin = list.data?.others.filter((i) => i.builtin) ?? []
  const others = list.data?.others.filter((i) => !i.builtin) ?? []
  const mine = list.data?.mine ?? []
  const [one, title] = NOUN[kind]

  return (
    <div className="flex h-full flex-col">
      <PageHeader title={title}>
        <div className="join" role="group" aria-label="Scope">
          {SCOPES.map((s) => (
            <button key={s.id} type="button" className="btn btn-sm join-item" aria-pressed={scope === s.id} disabled={s.id === 'project' && every} title={s.id === 'project' && every ? 'All projects is selected: pick one at the top to see its own' : undefined} onClick={() => setScope(s.id)}>
              {s.label}
            </button>
          ))}
        </div>
        <NewItem kind={kind} project={project} all={every} />
      </PageHeader>
      <div className="text-muted flex min-h-7 flex-none items-center border-b border-base-300 bg-base-200 px-3 text-[12px]">
        {scope === 'project'
          ? `Scoped to ${project ?? 'the current project'}: they show that project only.`
          : scope === 'cross'
            ? 'Cross-project: each covers every project; filter or group by project inside.'
            : `Every ${one}, shared with everyone. A project ${one} shows that project only; a cross-project one covers all of them.`}
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-base-100">
        {list.error ? (
          <ErrorState error={list.error} onRetry={list.reload} />
        ) : !list.data ? (
          list.loading ? <Loading /> : <Empty>Pick a project.</Empty>
        ) : (
          <div className="flex flex-col gap-3 pb-4">
            {builtin.length > 0 && (
              <Section title="Default">
                <ItemTable kind={kind} items={builtin} owner={false} label={`Default ${title.toLowerCase()}`} />
              </Section>
            )}
            <Section title="Mine" count={mine.length}>
              {mine.length ? <ItemTable kind={kind} items={mine} owner={false} label={`My ${title.toLowerCase()}`} /> : <Empty>None of yours here yet. New {one} starts one.</Empty>}
            </Section>
            <Section title="Others" count={others.length}>
              {others.length ? <ItemTable kind={kind} items={others} owner label={`Others’ ${title.toLowerCase()}`} /> : <Empty>Nobody else has made one here.</Empty>}
            </Section>
          </div>
        )}
      </div>
    </div>
  )
}
