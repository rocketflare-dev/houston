// The settings area's own nav: a narrow column on the page surface, left of the settings page, apart from the rail.
// "You" and "Reference" for everyone; "Admin" only for admins (App.tsx sends anyone else from those pages to /settings/account).
import { useCallback, useId, type ReactNode } from 'react'
import { onLinkClick, type Route } from '../lib/router'
import { useProjectLock } from './PageChrome'
import { useChrome } from '../store/chrome'
import { useSession } from '../store/session'

type Item = { href: string; label: string; match: Route['name'][] }

const GROUPS: { heading: string; admin?: boolean; items: Item[] }[] = [
  { heading: 'You', items: [{ href: '/settings/account', label: 'Account', match: ['account'] }] },
  { heading: 'Reference', items: [{ href: '/settings/prices', label: 'Model prices', match: ['modelPrices'] }] },
  {
    heading: 'Admin',
    admin: true,
    items: [
      { href: '/settings/users', label: 'Users', match: ['adminUsers'] },
      { href: '/settings/projects', label: 'Projects', match: ['projects', 'project'] },
      { href: '/settings/channels', label: 'Channels', match: ['channels'] },
      { href: '/settings/mcp', label: 'MCP server', match: ['mcpSettings'] },
    ],
  },
]

/** Every route the settings nav holds: App.tsx wraps these pages in it, the rail's Settings item matches them. */
export const SETTINGS_ROUTES = GROUPS.flatMap((g) => g.items.flatMap((i) => i.match))

function Group({ heading, items, route }: { heading: string; items: Item[]; route: Route }) {
  const id = useId()
  return (
    <div className="flex flex-col gap-0.5">
      <h2 id={id} className="text-muted px-2 pb-0.5 text-[11px] font-semibold uppercase tracking-wider">
        {heading}
      </h2>
      <ul className="flex flex-col gap-px" aria-labelledby={id}>
        {items.map((i) => (
          <li key={i.href}>
            <a href={i.href} onClick={onLinkClick} className="settings-item" aria-current={i.match.includes(route.name) ? 'page' : undefined}>
              {i.label}
            </a>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function SettingsLayout({ route, children }: { route: Route; children: ReactNode }) {
  const admin = !!useSession((s) => s.user?.isAdmin)
  // settings aren't per project: the switcher stays in place, read-only
  useProjectLock({ label: 'All projects', title: 'Settings apply to every project' })
  // the page's toolbar belongs to the panel, right of this nav, not across the top of both
  const set = useChrome((s) => s.set)
  const panelBar = useCallback((el: HTMLDivElement | null) => set({ panelBarEl: el }), [set])
  return (
    <div className="grid min-h-full grid-cols-[minmax(10rem,max-content)_minmax(0,1fr)]">
      <nav aria-label="Settings" className="border-e border-base-300 bg-base-100">
        <div className="sticky top-0 flex flex-col gap-4 px-2 py-3">
          {GROUPS.filter((g) => !g.admin || admin).map((g) => (
            <Group key={g.heading} heading={g.heading} items={g.items} route={route} />
          ))}
        </div>
      </nav>
      <div className="min-w-0">
        <div ref={panelBar} className="page-bars sticky top-0 z-10 flex flex-col empty:hidden" />
        {children}
      </div>
    </div>
  )
}
