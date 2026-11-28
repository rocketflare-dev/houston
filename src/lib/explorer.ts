import { useCallback, useEffect, useMemo, useRef } from 'react'
import { parseState, stateToSearch, type ExplorerSignal, type ExplorerState } from '../../shared/query/url'
import { resolveRange, type TimeRange } from '../../shared/query/ast'
import { navigate, useSearch } from './router'
import { useSession } from '../store/session'

/**
 * Keeps `?project=` in the URL and the switcher in step: a link with a project opens that project; switching
 * project rewrites the URL (replace, so back doesn't flip projects). Returns the project slug to query.
 */
export function useProjectParam(): string | null {
  const search = useSearch()
  const { current, projects, setCurrent } = useSession()
  const fromUrl = new URLSearchParams(search).get('project')
  const prev = useRef(current)
  useEffect(() => {
    // null → a slug is the project list arriving, not a switch
    const switched = prev.current !== null && prev.current !== current
    prev.current = current
    if (!current || !projects.length) return
    if (!switched && fromUrl && fromUrl !== current && projects.some((p) => p.slug === fromUrl)) return setCurrent(fromUrl)
    if (fromUrl !== current) {
      const p = new URLSearchParams(location.search)
      p.set('project', current)
      navigate(location.pathname + '?' + p.toString(), true)
    }
  }, [current, fromUrl, projects, setCurrent])
  return current
}

/** Explorer/Traces query state from the URL; `set` pushes a new history entry (replace for small tweaks). */
export function useExplorerState(defaultSignal: ExplorerSignal) {
  const search = useSearch()
  const project = useProjectParam()
  const st = useMemo(() => parseState(search, defaultSignal), [search, defaultSignal])
  const set = useCallback(
    (patch: Partial<ExplorerState>, replace = false) => {
      const next = { ...parseState(location.search, defaultSignal), ...patch }
      if (project) next.project = project
      navigate(location.pathname + '?' + stateToSearch(next, defaultSignal), replace)
    },
    [defaultSignal, project],
  )
  return { st, set, project }
}

/**
 * A relative range resolved once per run (`run` changes with the query and on Refresh), so the rows and the
 * histogram cover the same window and a relative range moves on when the query is re-run.
 */
export function useResolvedRange(range: TimeRange, run: string) {
  const key = JSON.stringify(range)
  return useMemo(() => resolveRange(JSON.parse(key) as TimeRange, Date.now()), [key, run])
}

/** `/` focuses the search box (unless typing somewhere already). */
export function useSlashFocus(ref: React.RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as Element | null
      if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return
      e.preventDefault()
      ref.current?.focus()
      ref.current?.select()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [ref])
}
