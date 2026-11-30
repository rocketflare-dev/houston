// The drizzle-cube client root (lazy: this file and everything it imports load in the cube chunk, with recharts and
// drizzle-cube's styles). CubeProvider on /api/cube with the session cookie, X-Houston-Project only for a
// project-scoped item, X-Houston-Range (the top bar's time range: the window of every query that states none), its
// own query client; houston's series tokens as the chart palette; dark mode in step; images from other origins shown
// as links (lib/external-images.ts).
import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { CubeProvider, registerColorPalettes } from 'drizzle-cube/client'
import 'drizzle-cube/client/styles.css'
import { toHex } from '../../shared/contrast'
import { HOUSTON_PALETTE } from '../../shared/dashboards/overview'
import type { TimeRange } from '../../shared/query/ast'
import { rangeHeader } from '../../shared/query/range'
import { guardExternalImages } from '../lib/external-images'
import { currentTheme, watchTheme } from '../lib/theme'

const SERIES = 8

export type Palette = { name: string; label: string; colors: string[]; gradient: string[] }

/** The palette from the theme's --series-1…8 (drizzle-cube's charts take hex only). */
function registerPalette(): Palette {
  const css = getComputedStyle(document.documentElement)
  const colors = Array.from({ length: SERIES }, (_, i) => css.getPropertyValue(`--series-${i + 1}`).trim()).filter(Boolean).map(toHex)
  // the gradient (heat maps): the theme's surface to its first series
  const gradient = [toHex(css.getPropertyValue('--surface-inset').trim() || colors[0]), colors[1], colors[0]]
  const palette = { name: HOUSTON_PALETTE, label: 'Houston', colors, gradient }
  registerColorPalettes([palette])
  return palette
}

/**
 * The theme in effect, with the palette registered for it and drizzle-cube's `dark` class on <html> (its own charts
 * read the class). Key charts by it: drizzle-cube resolves a palette once per mount.
 */
export function useCubeTheme(): { theme: string; palette: Palette } {
  const theme = useSyncExternalStore(watchTheme, currentTheme)
  const palette = useMemo(() => registerPalette(), [theme]) // before the first render that uses it
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'houston-dark')
    return () => document.documentElement.classList.remove('dark')
  }, [theme])
  return { theme, palette }
}

const features = {
  useAnalysisBuilder: true,
  enableAI: false,
  showSchemaDiagram: false,
  // refresh is houston's (the top bar's Refresh and Auto), not drizzle-cube's per-card timers
  refresh: { enabled: false },
  portletExpand: true,
  // houston's own debugging is the query log, not the card's config dump
  showDebug: false,
  // the time range is the top bar's (X-Houston-Range): no date filters, presets or chips of drizzle-cube's
  dateRangeFilter: false,
  // unscaled and editable from 1024 px of canvas (the rail and padding take the rest of a laptop screen)
  desktopMinWidth: 1024,
  // granularity from the window (DashboardProvider's dateRangeHint): minutes for 15 min, days for 7 days
  autoGranularity: true,
}
const MODES = ['rows' as const]

/** drizzle-cube's notebook copy in houston's words (no "AI" wording; examples about telemetry). */
const TRANSLATIONS = {
  'notebook.aiAssistant': 'Questions',
  'notebook.emptyState.title': 'Ask about your telemetry',
  'notebook.emptyState.description': 'Questions are answered from logs, spans and metrics in the top bar’s time range, with charts in the notebook.',
  'notebook.emptyState.example1': '"Which services had the most errors?"',
  'notebook.emptyState.example2': '"p95 latency by service over time"',
  'notebook.emptyState.example3': '"What are the slowest routes?"',
  'notebook.chatInput.placeholder': 'Ask about errors, latency, traffic…',
  'notebook.canvas.emptyDescription': 'Ask a question on the right: the charts and notes that answer it appear here.',
  'notebook.collapsed.expandChat': 'Show the questions',
  'notebook.collapsed.aiChat': 'Questions',
}

export { rangeHeader }

/** `project`: the item's project id when it is project-scoped (the cube routes then cover that project only).
 *  `range`: the window for queries that state none. */
export function CubeRoot({ project, range, children }: { project: string | null; range: TimeRange; children: ReactNode }) {
  const win = rangeHeader(range)
  const apiOptions = useMemo(
    () => ({ apiUrl: '/api/cube', credentials: 'same-origin' as const, headers: { 'X-Houston-Range': win, ...(project ? { 'X-Houston-Project': project } : {}) } }),
    [project, win],
  )
  // markdown here (notebook blocks, cards, chat) may not show images from elsewhere; modals portal to <body>, so watch it
  useEffect(() => guardExternalImages(document.body), [])
  // one provider (and query client) per scope and window: the client's cache keys are the queries alone, so another
  // scope or window must never be served this one's results
  return (
    <CubeProvider key={`${project ?? 'cross'}|${win}`} apiOptions={apiOptions} features={features} dashboardModes={MODES} locale="en-GB" translations={TRANSLATIONS}>
      {children}
    </CubeProvider>
  )
}
