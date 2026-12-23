// What the Shell's two header rows show for the current page. Pages fill it through components/PageChrome.tsx
// (PageTitle, PageBar, useTimeControl, useTimeLock, useRefreshControl, useProjectLock); the Shell renders it.
// Everything a page sets is cleared when the page unmounts, so a page that sets nothing gets the defaults: the project
// switcher free, the time picker and Refresh disabled with the route's reason.
import { create } from 'zustand'
import type { TimeRange } from '../../shared/query/ast'

/** A page that owns its scope (a dashboard): the switcher shows this, read-only. */
export type ProjectLock = { label: string; title: string }
export type TimeLock = { value: TimeRange; title: string }
export type TimeControl = { value: TimeRange; onChange(r: TimeRange): void }
/** Refresh, and optionally auto-refresh every `seconds` (the Shell runs the timer while the tab is visible). */
export type RefreshControl = { run(): void; autoSeconds?: number }

type Chrome = {
  titleEl: HTMLElement | null
  barEl: HTMLElement | null
  /** A layout's own place for the toolbar (the settings panel), used instead of barEl while it's mounted. */
  panelBarEl: HTMLElement | null
  project: ProjectLock | null
  time: TimeControl | null
  /** Why the time picker is off, when the page says (else the Shell's reason for the route). */
  timeOff: string | null
  /** A fixed window the page has: shown instead of the remembered range, read-only. */
  timeLock: TimeLock | null
  refresh: RefreshControl | null
  /** Auto-refresh on (for pages that offer it); remembered for the tab. */
  auto: boolean
  set(patch: Partial<Omit<Chrome, 'set'>>): void
}

export const useChrome = create<Chrome>((set) => ({
  titleEl: null,
  barEl: null,
  panelBarEl: null,
  project: null,
  time: null,
  timeOff: null,
  timeLock: null,
  refresh: null,
  auto: true,
  set: (patch) => set(patch),
}))
