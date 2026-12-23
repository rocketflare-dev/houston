// How a page fills the Shell's header (store/chrome.ts). Row 1, on every page: <PageTitle> on the left; on the right
// the project switcher (useProjectLock pins it), the time picker (useTimeControl turns it on,
// useTimeLock pins it) and Refresh (useRefreshControl). Row 2: <PageBar>, the page's own filters and actions; absent
// when no page renders one.
// A page never places the project or time controls itself.
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ALL_PROJECTS } from '../../shared/project-scope'
import type { TimeRange } from '../../shared/query/ast'
import { useProjectParam } from '../lib/project'
import { useChrome, type ProjectLock } from '../store/chrome'
import { useSession } from '../store/session'

/** Row 1, left: the page title or breadcrumb. */
export function PageTitle({ children }: { children: ReactNode }) {
  const el = useChrome((s) => s.titleEl)
  return el ? createPortal(<h1 className="flex min-w-0 items-center gap-2 truncate text-[14px] font-semibold">{children}</h1>, el) : null
}

/** Row 2: the page's toolbar. Children are laid out as one dense line (`className` to change that); `below` adds
 *  full-width strips under it (the Explorer's Ask and filter rows). */
export function PageBar({ children, below, className }: { children?: ReactNode; below?: ReactNode; className?: string }) {
  const el = useChrome((s) => s.panelBarEl ?? s.barEl)
  if (!el) return null
  return createPortal(
    <>
      {children && <div className={className ?? 'page-bar flex flex-wrap items-center gap-2'}>{children}</div>}
      {below}
    </>,
    el,
  )
}

/** The title and, when there are any, the toolbar's children (right-aligned): the old page header in one call. */
export function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <>
      <PageTitle>{title}</PageTitle>
      {children && (
        <PageBar>
          <div className="ms-auto flex flex-wrap items-center justify-end gap-2">{children}</div>
        </PageBar>
      )}
    </>
  )
}

/** Turn the top bar's time picker on for this page: it shows `value` and calls `onChange`. A null value turns it off
 *  for now, with `off` as the reason. */
export function useTimeControl(value: TimeRange | null, onChange: (r: TimeRange) => void, off?: string) {
  const fn = useRef(onChange)
  fn.current = onChange
  const set = useChrome((s) => s.set)
  const key = value ? JSON.stringify(value) : null
  useEffect(() => {
    set({ time: key ? { value: JSON.parse(key) as TimeRange, onChange: (r) => fn.current(r) } : null, timeOff: key ? null : (off ?? null) })
  }, [key, off, set])
  useEffect(() => () => set({ time: null, timeOff: null }), [set])
}

/** A page with a window of its own: the time picker shows it, off, with the reason. */
export function useTimeLock(range: TimeRange, title: string) {
  const set = useChrome((s) => s.set)
  const key = JSON.stringify(range)
  useEffect(() => {
    set({ timeLock: { value: JSON.parse(key) as TimeRange, title } })
  }, [key, title, set])
  useEffect(() => () => set({ timeLock: null }), [set])
}

/** Turn Refresh on for this page; `autoSeconds` adds auto-refresh at that interval. */
export function useRefreshControl(run: (() => void) | null, autoSeconds?: number) {
  const fn = useRef(run)
  fn.current = run
  const set = useChrome((s) => s.set)
  const on = !!run
  useEffect(() => {
    set({ refresh: on ? { run: () => fn.current?.(), autoSeconds } : null })
  }, [on, autoSeconds, set])
  useEffect(() => () => set({ refresh: null }), [set])
}

/** Pin the project switcher (read-only) to a label: a dashboard's project, or "All projects". null = free. */
export function useProjectLock(lock: ProjectLock | null) {
  const set = useChrome((s) => s.set)
  const key = lock ? JSON.stringify(lock) : null
  useEffect(() => {
    set({ project: key ? (JSON.parse(key) as ProjectLock) : null })
  }, [key, set])
  useEffect(() => () => set({ project: null }), [set])
}

/** One issue's or monitor's page: its project, and the scope its list goes back to. Opened with every project
 *  selected, that is all of them, and the switcher shows the item's own project, read-only. */
export function useItemProject(noun: string): { project: string | null; list: string | null } {
  const project = useProjectParam()
  const { current, projects } = useSession()
  const all = current === ALL_PROJECTS
  const name = projects.find((p) => p.slug === project)?.name ?? project
  useProjectLock(all && name ? { label: name, title: `The project of this ${noun}. All projects is still selected.` } : null)
  return { project, list: all ? ALL_PROJECTS : project }
}
