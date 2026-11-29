import { useCallback, useEffect, useMemo, useRef } from 'react'
import { parseState, stateToSearch, type ExplorerSignal, type ExplorerState } from '../../shared/query/url'
import { resolveRange, type TimeRange } from '../../shared/query/ast'
import { pickRange, rangeFromSearch, withRange } from '../../shared/query/range'
import { navigate, useSearch } from './router'
import { useSession } from '../store/session'
import { useTimeRange } from '../store/range'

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

/**
 * The page's time range: the URL's when it has one (remembered app-wide), else the remembered one, written into the
 * URL (replace) so the address bar stays a shareable link.
 */
export function useGlobalRange(): TimeRange {
  const search = useSearch()
  const remembered = useTimeRange((s) => s.range)
  const setRange = useTimeRange((s) => s.setRange)
  const fromUrl = rangeFromSearch(search)
  const pick = pickRange(fromUrl, remembered)
  const key = JSON.stringify(pick)
  useEffect(() => {
    const { remember, fill, range } = JSON.parse(key) as ReturnType<typeof pickRange>
    if (remember) setRange(remember)
    if (fill) navigate(location.pathname + '?' + withRange(location.search, range), true)
  }, [key, setRange])
  return pick.range
}

/** Explorer/Traces query state from the URL and the global range; `set` pushes a new history entry (replace for small tweaks). */
export function useExplorerState(defaultSignal: ExplorerSignal) {
  const search = useSearch()
  const project = useProjectParam()
  const range = useGlobalRange()
  const rangeKey = JSON.stringify(range)
  const st = useMemo(() => ({ ...parseState(search, defaultSignal), range: JSON.parse(rangeKey) as TimeRange }), [search, defaultSignal, rangeKey])
  const set = useCallback(
    (patch: Partial<ExplorerState>, replace = false) => {
      const range = rangeFromSearch(location.search) ?? useTimeRange.getState().range
      const next = { ...parseState(location.search, defaultSignal), range, ...patch }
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
