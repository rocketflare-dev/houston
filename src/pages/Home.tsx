// Home (/): where to go next, dense and calm. The ask box on top (a question becomes a cross-project notebook); below
// it link cards: Explore, Dashboards (the default, then the latest), Monitors (firing in the current project), Notebooks.
// Existing list routes only. Old Explorer links (/?<state>) are redirected before this renders (App.tsx).
import type { ReactNode } from 'react'
import { formatAgo } from '../../shared/format'
import { ALL_PROJECTS } from '../../shared/project-scope'
import { PageHeader } from '../components/PageChrome'
import { ScopeBadge } from '../components/CubeItemList'
import { HomeAsk } from '../components/HomeAsk'
import { api, errorText, withProject } from '../lib/api'
import { itemHref, type Lists } from '../lib/dashboards'
import type { ProjectMonitor } from '../lib/monitors'
import { onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSession } from '../store/session'

const RECENT = 5

const EXPLORE = [
  { href: '/explorer', label: 'Explorer', note: 'Search logs and spans, aggregate, save queries' },
  { href: '/traces', label: 'Traces', note: 'Requests end to end, slowest and failing first' },
  { href: '/events', label: 'Events', note: 'Orders, sign-ups, deploys: what happened, how often, for whom' },
  { href: '/issues', label: 'Issues', note: 'Errors grouped: which are new, which came back, which are fixed' },
  { href: '/services', label: 'Services', note: 'Rate, errors and latency per service' },
  { href: '/tail', label: 'Live tail', note: 'Logs and spans as they arrive' },
]

function Card({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel flex min-w-0 flex-col">
      <header className="flex min-h-8 items-center gap-2 border-b border-base-300 px-3">
        <h2 className="text-muted text-[11px] font-medium uppercase tracking-wide">{title}</h2>
        <div className="ms-auto">{action}</div>
      </header>
      <ul className="flex flex-col py-1">{children}</ul>
    </section>
  )
}

function Row({ href, label, note, extra }: { href: string; label: ReactNode; note?: ReactNode; extra?: ReactNode }) {
  return (
    <li>
      <a href={href} onClick={onLinkClick} className="home-row flex min-w-0 items-baseline gap-2 px-3 py-1.5">
        <span className="max-w-[70%] shrink-0 truncate font-medium">{label}</span>
        {note && <span className="text-muted truncate text-[12px]">{note}</span>}
        {extra && <span className="ms-auto flex flex-none items-center gap-2">{extra}</span>}
      </a>
    </li>
  )
}

const Note = ({ children }: { children: ReactNode }) => <li className="text-muted px-3 py-1.5 text-[12px]">{children}</li>

function Dashboards() {
  const r = useAsync('home|dashboards', (signal) => api<Lists>('/dashboards', { signal }))
  const all = r.data ? [...r.data.mine, ...r.data.others] : []
  const builtin = all.filter((d) => d.builtin)
  const recent = all.filter((d) => !d.builtin).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT)
  return (
    <Card title="Dashboards" action={<a href="/dashboards" onClick={onLinkClick} className="link link-hover text-[12px]">All dashboards</a>}>
      {r.error ? (
        <Note>{errorText(r.error)}</Note>
      ) : !r.data ? (
        <Note>Loading…</Note>
      ) : (
        <>
          {builtin.map((d) => (
            <Row key={d.id} href={itemHref('dashboards', d.id)} label={d.name} note={d.description} extra={<span className="badge badge-xs badge-primary badge-soft">Default</span>} />
          ))}
          {recent.map((d) => (
            <Row key={d.id} href={itemHref('dashboards', d.id)} label={d.name} extra={<><ScopeBadge item={d} /><span className="text-muted font-mono text-[11px]">{formatAgo(d.updatedAt)}</span></>} />
          ))}
          {!recent.length && <Note>No dashboards of the team’s yet: start one from All dashboards.</Note>}
        </>
      )}
    </Card>
  )
}

function Notebooks() {
  const r = useAsync('home|notebooks', (signal) => api<Lists>('/notebooks', { signal }))
  const recent = r.data ? [...r.data.mine, ...r.data.others].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT) : []
  return (
    <Card title="Notebooks" action={<a href="/notebooks" onClick={onLinkClick} className="link link-hover text-[12px]">All notebooks</a>}>
      {r.error ? <Note>{errorText(r.error)}</Note> : null}
      {recent.map((n) => (
        <Row key={n.id} href={itemHref('notebooks', n.id)} label={n.name} extra={<span className="text-muted font-mono text-[11px]">{formatAgo(n.updatedAt)}</span>} />
      ))}
      <Row href="/notebooks" label="New notebook" />
    </Card>
  )
}

function Monitors() {
  const { current, projects } = useSession()
  const r = useAsync(current ? `home|monitors|${current}` : null, (signal) => api<{ monitors: ProjectMonitor[] }>(withProject('/monitors', current!), { signal }))
  const list = r.data?.monitors ?? []
  const firing = list.filter((m) => m.enabled && m.status.state === 'firing')
  const name = current === ALL_PROJECTS ? 'all projects' : projects.find((p) => p.slug === current)?.name ?? current
  const href = `/monitors?project=${encodeURIComponent(current ?? '')}`
  return (
    <Card title="Monitors" action={current && <a href={href} onClick={onLinkClick} className="link link-hover text-[12px]">All monitors</a>}>
      {!current ? (
        <Note>No project yet.</Note>
      ) : r.error ? (
        <Note>{errorText(r.error)}</Note>
      ) : !r.data ? (
        <Note>Loading…</Note>
      ) : (
        <>
          <Row
            href={href}
            label={firing.length ? <span className="tone-error">{firing.length} firing</span> : 'Nothing firing'}
            note={`${list.length} monitor${list.length === 1 ? '' : 's'} in ${name}`}
          />
          {firing.slice(0, RECENT).map((m) => (
            <Row key={m.id} href={`/monitors/${m.id}?project=${encodeURIComponent(m.project.slug)}`} label={m.name} extra={<span className="tone-error text-[12px]">firing</span>} />
          ))}
        </>
      )}
    </Card>
  )
}

export function Home() {
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Home" />
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div className="mx-auto flex max-w-6xl flex-col gap-4">
          <HomeAsk />
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,22rem),1fr))]">
            <Card title="Explore">
              {EXPLORE.map((e) => (
                <Row key={e.href} href={e.href} label={e.label} note={e.note} />
              ))}
            </Card>
            <Dashboards />
            <Monitors />
            <Notebooks />
          </div>
        </div>
      </div>
    </div>
  )
}
