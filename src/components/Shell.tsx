import { useCallback, useEffect, type ReactNode } from 'react'
import { ALL_PROJECTS } from '../../shared/project-scope'
import { navigate, onLinkClick, type Route } from '../lib/router'
import { useSession } from '../store/session'
import { useChrome } from '../store/chrome'
import { useTimeRange } from '../store/range'
import { dashboardsHref } from '../lib/dashboards'
import { Icon, type IconName } from './Icon'
import { SETTINGS_ROUTES } from './SettingsLayout'
import { LogoMark } from './LogoMark'
import { ThemeSwitch } from './ThemeSwitch'
import { TimeRangePicker } from './TimeRangePicker'

type NavItem = { href: string | (() => string); label: string; icon: IconName; match: Route['name'][] }

// Home alone, then Analysis first; Settings last under Admin, for everyone (its own nav splits You and Admin)
const NAV: { heading?: string; items: NavItem[] }[] = [
  { items: [{ href: '/', label: 'Home', icon: 'home', match: ['home'] }] },
  {
    heading: 'Analysis',
    items: [
      // the dashboard last opened, else Houston overview
      { href: dashboardsHref, label: 'Dashboards', icon: 'squares', match: ['dashboards', 'dashboard'] },
      { href: '/notebooks', label: 'Notebooks', icon: 'bookOpen', match: ['notebooks', 'notebook'] },
      { href: '/database', label: 'Database', icon: 'database', match: ['database'] },
      { href: '/llm', label: 'AI', icon: 'sparkles', match: ['llm'] },
    ],
  },
  {
    heading: 'Observability',
    items: [
      { href: '/explorer', label: 'Explorer', icon: 'search', match: ['explorer'] },
      { href: '/traces', label: 'Traces', icon: 'bars', match: ['traces', 'trace'] },
      { href: '/events', label: 'Events', icon: 'bolt', match: ['events'] },
      { href: '/issues', label: 'Issues', icon: 'warning', match: ['issues', 'issue'] },
      { href: '/services', label: 'Services', icon: 'serverStack', match: ['services'] },
      { href: '/tail', label: 'Tail', icon: 'signal', match: ['tail'] },
      { href: '/monitors', label: 'Monitors', icon: 'bellAlert', match: ['monitors', 'monitorNew', 'monitor', 'monitorEdit'] },
    ],
  },
  { heading: 'Admin', items: [{ href: '/settings/account', label: 'Settings', icon: 'cog', match: SETTINGS_ROUTES }] },
]

/** Why the time picker is off on a page that doesn't turn it on (useTimeControl). */
function timeOff(route: Route): string {
  if (route.name === 'tail') return 'Live tail shows rows as they arrive'
  if (route.name === 'trace') return 'A trace covers its own time'
  if (route.name === 'dashboard') return 'Loading the dashboard'
  if (route.name === 'notebook') return 'Loading the notebook'
  if (['monitors', 'monitor', 'monitorNew', 'monitorEdit'].includes(route.name)) return 'Each monitor checks its own window'
  return 'This page has no time range'
}

/** Runs the page's auto-refresh while it's on and the tab is visible. */
function useAutoRefresh() {
  const refresh = useChrome((s) => s.refresh)
  const auto = useChrome((s) => s.auto)
  const seconds = refresh?.autoSeconds
  useEffect(() => {
    if (!refresh || !seconds || !auto) return
    const id = setInterval(() => document.visibilityState === 'visible' && refresh.run(), seconds * 1000)
    return () => clearInterval(id)
  }, [refresh, seconds, auto])
}

const every = (s: number) => (s % 60 ? `${s}s` : `${s / 60}m`)

/** Row 1, right: project, time range, refresh. Always all three, in the same place; off ones say why. */
function GlobalControls({ route }: { route: Route }) {
  const { projects, current, setCurrent } = useSession()
  const { project, time, timeOff: off, timeLock, refresh, auto, set } = useChrome()
  const remembered = useTimeRange((s) => s.range)
  useAutoRefresh()
  return (
    <div className="flex flex-none items-center gap-2">
      <label className="flex items-center gap-1.5">
        <span className="text-muted text-[12px]">Project</span>
        {project ? (
          <span className="input input-sm text-muted w-44 cursor-default truncate" title={project.title} aria-label={`Project: ${project.label} (${project.title})`}>
            {project.label}
          </span>
        ) : (
          <select className="select select-sm w-44" value={projects.length ? (current ?? '') : ''} onChange={(e) => setCurrent(e.target.value)} disabled={!projects.length}>
            {projects.length ? <option value={ALL_PROJECTS}>All projects</option> : <option value="">No projects</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </label>
      {time ? <TimeRangePicker value={time.value} onChange={time.onChange} /> : <TimeRangePicker value={timeLock?.value ?? remembered} onChange={() => {}} disabled={timeLock?.title ?? off ?? timeOff(route)} />}
      <div className="join">
        <button type="button" className="btn btn-sm join-item" onClick={() => refresh?.run()} disabled={!refresh} title={refresh ? 'Run this page’s queries again' : 'Nothing to refresh here'}>
          Refresh
        </button>
        {refresh?.autoSeconds && (
          <button type="button" className="btn btn-sm join-item font-normal" aria-pressed={auto} onClick={() => set({ auto: !auto })} title={auto ? `Refreshing every ${every(refresh.autoSeconds)}: click to stop` : 'Auto-refresh is off'}>
            Auto {every(refresh.autoSeconds)}
          </button>
        )}
      </div>
    </div>
  )
}

/** The app frame: the deep rail on the left (nav, theme, account); on the right the header (row 1: title and the
 *  global controls; row 2: the page's toolbar, when it has one), both fixed above the page, which scrolls. */
export function Shell({ route, children }: { route: Route; children: ReactNode }) {
  const { user, logout } = useSession()
  const set = useChrome((s) => s.set)
  const titleRef = useCallback((el: HTMLDivElement | null) => set({ titleEl: el }), [set])
  const barRef = useCallback((el: HTMLDivElement | null) => set({ barEl: el }), [set])
  return (
    <div className="flex h-full">
      <nav className="rail flex w-52 shrink-0 flex-col gap-3 p-2.5" aria-label="Main">
        <a href="/" onClick={onLinkClick} className="flex items-center gap-2 px-1.5 pt-1 text-[15px] font-semibold tracking-tight">
          <LogoMark size={20} />
          houston
        </a>
        <div className="flex flex-col gap-3">
          {NAV.map((g) => (
            <div key={g.heading ?? g.items[0].label} className="flex flex-col gap-0.5">
              {g.heading && <span className="rail-heading px-1.5 pb-0.5 text-[11px] font-bold uppercase tracking-wider">{g.heading}</span>}
              <ul className="flex flex-col gap-0.5" aria-label={g.heading}>
                {g.items.map((n) => (
                  <li key={n.label}>
                    <a href={typeof n.href === 'string' ? n.href : n.href()} onClick={onLinkClick} className="rail-item flex items-center gap-2" aria-current={n.match.includes(route.name) ? 'page' : undefined}>
                      <Icon name={n.icon} className="size-4" />
                      {n.label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="mt-auto flex flex-col gap-1 border-t border-[var(--rail-border)] pt-2">
          <div className="flex items-center justify-between gap-2 px-1.5 pb-1">
            <span className="rail-muted text-[11px] font-medium uppercase tracking-wide">Theme</span>
            <ThemeSwitch />
          </div>
          <a
            href="/settings/account"
            onClick={onLinkClick}
            className="rail-item truncate font-mono text-[11px]"
            title={`${user?.email}: account and CLI sessions`}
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
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="top-bar flex min-h-11 flex-none items-center gap-3 border-b border-base-300 bg-base-100 px-4 py-1.5">
          <div ref={titleRef} className="flex min-w-0 flex-1 items-center" />
          <GlobalControls route={route} />
        </header>
        <div ref={barRef} className="page-bars flex flex-none flex-col empty:hidden" />
        <main className="min-h-0 flex-1 overflow-auto">{children}</main>
      </div>
    </div>
  )
}

