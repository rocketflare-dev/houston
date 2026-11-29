import type { ReactNode } from 'react'
import { navigate, onLinkClick, type Route } from '../lib/router'
import { useSession } from '../store/session'
import { useSwitcher } from '../store/switcher'
import { dashboardsHref } from '../lib/dashboards'
import { LogoMark } from './LogoMark'
import { ThemeSwitch } from './ThemeSwitch'

const NAV: { href: string | (() => string); label: string; match: Route['name'][]; admin?: boolean }[] = [
  { href: '/', label: 'Home', match: ['home'] },
  { href: '/explorer', label: 'Explorer', match: ['explorer'] },
  { href: '/traces', label: 'Traces', match: ['traces', 'trace'] },
  { href: '/services', label: 'Services', match: ['services'] },
  { href: '/tail', label: 'Tail', match: ['tail'] },
  // the dashboard last opened, else Houston overview
  { href: dashboardsHref, label: 'Dashboards', match: ['dashboards', 'dashboard'] },
  { href: '/monitors', label: 'Monitors', match: ['monitors', 'monitorNew', 'monitor', 'monitorEdit', 'channels'] },
  { href: '/projects', label: 'Projects', match: ['projects', 'project'], admin: true },
  { href: '/admin/users', label: 'Admin', match: ['adminUsers'], admin: true },
]

/** The app frame: the deep rail on the left (project switcher, nav, account), the page on the right. */
export function Shell({ route, children }: { route: Route; children: ReactNode }) {
  const { user, projects, current, setCurrent, logout } = useSession()
  const switcher = useSwitcher((s) => s.state)
  return (
    <div className="flex h-full">
      <nav className="rail flex w-52 shrink-0 flex-col gap-3 p-2.5" aria-label="Main">
        <a href="/" onClick={onLinkClick} className="flex items-center gap-2 px-1.5 pt-1 text-[15px] font-semibold tracking-tight">
          <LogoMark size={20} />
          houston
        </a>
        {switcher.mode === 'free' && (
          <label className="flex flex-col gap-1">
            <span className="rail-muted px-1.5 text-[11px] font-medium uppercase tracking-wide">Project</span>
            <select className="rail-select" value={current ?? ''} onChange={(e) => setCurrent(e.target.value)} disabled={!projects.length}>
              {!projects.length && <option value="">No projects</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {switcher.mode === 'pinned' && (
          // a project-scoped dashboard: its project, not the switcher's
          <div className="flex flex-col gap-1" title="This dashboard is scoped to its project">
            <span className="rail-muted px-1.5 text-[11px] font-medium uppercase tracking-wide">Project</span>
            <span className="rail-select flex items-center truncate">{switcher.name}</span>
          </div>
        )}
        <ul className="flex flex-col gap-0.5">
          {NAV.filter((n) => !n.admin || user?.isAdmin).map((n) => (
            <li key={n.label}>
              <a href={typeof n.href === 'string' ? n.href : n.href()} onClick={onLinkClick} className="rail-item" aria-current={n.match.includes(route.name) ? 'page' : undefined}>
                {n.label}
              </a>
            </li>
          ))}
        </ul>
        <div className="mt-auto flex flex-col gap-1 border-t border-[var(--rail-border)] pt-2">
          <div className="flex items-center justify-between gap-2 px-1.5 pb-1">
            <span className="rail-muted text-[11px] font-medium uppercase tracking-wide">Theme</span>
            <ThemeSwitch />
          </div>
          <a
            href="/account"
            onClick={onLinkClick}
            className="rail-item truncate font-mono text-[11px]"
            title={`${user?.email}: account and CLI sessions`}
            aria-current={route.name === 'account' ? 'page' : undefined}
          >
            {user?.email}
          </a>
          <button
            type="button"
            className="rail-item text-left"
            onClick={async () => {
              await logout()
              navigate('/login', true)
            }}
          >
            Sign out
          </button>
        </div>
      </nav>
      <main className="min-w-0 flex-1 overflow-auto">{children}</main>
    </div>
  )
}

export function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex min-h-11 flex-none flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-base-300 bg-base-100 px-4 py-1.5">
      <h1 className="text-[14px] font-semibold">{title}</h1>
      <div className="ms-auto flex flex-wrap items-center justify-end gap-2">{children}</div>
    </header>
  )
}
