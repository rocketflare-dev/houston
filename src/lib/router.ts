import { useEffect, useState, useSyncExternalStore } from 'react'
import { movedPath } from '../../shared/settings'

export type Route =
  | { name: 'home' }
  | { name: 'explorer' }
  | { name: 'dashboards' }
  | { name: 'dashboard'; id: string }
  | { name: 'notebooks' }
  | { name: 'notebook'; id: string }
  | { name: 'traces' }
  | { name: 'trace'; traceId: string }
  | { name: 'events' }
  | { name: 'issues' }
  | { name: 'issue'; id: string }
  | { name: 'services' }
  | { name: 'database' }
  | { name: 'llm' }
  | { name: 'tail' }
  | { name: 'monitors' }
  | { name: 'monitorNew' }
  | { name: 'monitor'; id: string }
  | { name: 'monitorEdit'; id: string }
  | { name: 'channels' }
  | { name: 'modelPrices' }
  | { name: 'projects' }
  | { name: 'project'; slug: string }
  | { name: 'adminUsers' }
  | { name: 'account' }
  | { name: 'mcpSettings' }
  | { name: 'cliConfirm' }
  | { name: 'consent' }
  | { name: 'login' }
  | { name: 'verify' }
  | { name: 'notFound' }
  | { name: 'redirect'; to: string }

/** `search` is kept on a redirect from a moved page (`shared/settings.ts`). */
export function parse(path: string, search = ''): Route {
  const moved = movedPath(path, search)
  if (moved) return { name: 'redirect', to: moved }
  path = path.replace(/\/+$/, '') || '/'
  if (path === '/') return { name: 'home' }
  if (path === '/explorer') return { name: 'explorer' }
  if (path === '/dashboards') return { name: 'dashboards' }
  // an id, or a builtin's name (/dashboards/overview)
  const d = path.match(/^\/dashboards\/([0-9a-f-]{36}|[a-z][a-z0-9-]{0,31})$/)
  if (d) return { name: 'dashboard', id: d[1] }
  if (path === '/notebooks') return { name: 'notebooks' }
  const nb = path.match(/^\/notebooks\/([0-9a-f-]{36})$/)
  if (nb) return { name: 'notebook', id: nb[1] }
  if (path === '/traces') return { name: 'traces' }
  const t = path.match(/^\/traces\/([0-9a-fA-F]{32})$/)
  if (t) return { name: 'trace', traceId: t[1].toLowerCase() }
  if (path === '/events') return { name: 'events' }
  if (path === '/issues') return { name: 'issues' }
  const issue = path.match(/^\/issues\/([0-9a-fA-F]{32})$/)
  if (issue) return { name: 'issue', id: issue[1].toLowerCase() }
  if (path === '/services') return { name: 'services' }
  if (path === '/database') return { name: 'database' }
  if (path === '/llm') return { name: 'llm' }
  if (path === '/tail') return { name: 'tail' }
  if (path === '/monitors') return { name: 'monitors' }
  if (path === '/monitors/new') return { name: 'monitorNew' }
  const mon = path.match(/^\/monitors\/([0-9a-f-]{36})(\/edit)?$/)
  if (mon) return mon[2] ? { name: 'monitorEdit', id: mon[1] } : { name: 'monitor', id: mon[1] }
  if (path === '/settings/account') return { name: 'account' }
  if (path === '/settings/users') return { name: 'adminUsers' }
  if (path === '/settings/projects') return { name: 'projects' }
  const m = path.match(/^\/settings\/projects\/([a-z0-9-]+)$/)
  if (m) return { name: 'project', slug: m[1] }
  if (path === '/settings/channels') return { name: 'channels' }
  if (path === '/settings/prices') return { name: 'modelPrices' }
  if (path === '/settings/mcp') return { name: 'mcpSettings' }
  if (path === '/consent') return { name: 'consent' }
  if (path === '/cli') return { name: 'cliConfirm' }
  if (path === '/login') return { name: 'login' }
  if (path === '/auth/verify') return { name: 'verify' }
  return { name: 'notFound' }
}

export function navigate(path: string, replace = false) {
  if (location.pathname + location.search === path) return
  history[replace ? 'replaceState' : 'pushState'](null, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/** Plain left clicks on in-app links go through navigate(); modified clicks open as usual. */
export function onLinkClick(e: React.MouseEvent<HTMLAnchorElement>) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const href = e.currentTarget.getAttribute('href')
  if (!href?.startsWith('/')) return
  e.preventDefault()
  navigate(href)
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.pathname, location.search))
  useEffect(() => {
    const on = () => setRoute(parse(location.pathname, location.search))
    window.addEventListener('popstate', on)
    return () => window.removeEventListener('popstate', on)
  }, [])
  return route
}

const subscribe = (on: () => void) => {
  window.addEventListener('popstate', on)
  return () => window.removeEventListener('popstate', on)
}

/** The current query string (with `?`), re-rendering on navigate() and back/forward. */
export const useSearch = () => useSyncExternalStore(subscribe, () => location.search)
