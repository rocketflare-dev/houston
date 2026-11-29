// The drizzle-cube client root (lazy: this file and everything it imports load in the cube chunk, with recharts and
// drizzle-cube's styles). CubeProvider on /api/cube with the session cookie, X-Houston-Project only for a
// project-scoped item, its own query client; houston's series tokens as the chart palette; dark mode in step.
import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { CubeProvider, registerColorPalettes } from 'drizzle-cube/client'
import 'drizzle-cube/client/styles.css'
import { toHex } from '../../shared/contrast'
import { HOUSTON_PALETTE } from '../../shared/dashboards/overview'
import { currentTheme, watchTheme } from '../lib/theme'

const SERIES = 8

/** The palette from the theme's --series-1…8 (drizzle-cube's charts take hex only). */
function registerPalette() {
  const css = getComputedStyle(document.documentElement)
  const colors = Array.from({ length: SERIES }, (_, i) => css.getPropertyValue(`--series-${i + 1}`).trim()).filter(Boolean).map(toHex)
  // the gradient (heat maps): the theme's surface to its first series
  const gradient = [toHex(css.getPropertyValue('--surface-inset').trim() || colors[0]), colors[1], colors[0]]
  registerColorPalettes([{ name: HOUSTON_PALETTE, label: 'Houston', colors, gradient }])
}

/**
 * The theme in effect, with the palette registered for it and drizzle-cube's `dark` class on <html> (its own charts
 * read the class). Key charts by it: drizzle-cube resolves a palette once per mount.
 */
export function useCubeTheme(): string {
  const theme = useSyncExternalStore(watchTheme, currentTheme)
  useMemo(() => registerPalette(), [theme]) // before the first render that uses it
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'houston-dark')
    return () => document.documentElement.classList.remove('dark')
  }, [theme])
  return theme
}

const features = {
  useAnalysisBuilder: true,
  enableAI: false,
  showSchemaDiagram: false,
  editToolbar: 'top' as const,
  refresh: { enabled: true, minIntervalSeconds: 30 },
  portletExpand: true,
}
const MODES = ['rows' as const]

/** `project`: the item's project id when it is project-scoped (the cube routes then cover that project only). */
export function CubeRoot({ project, children }: { project: string | null; children: ReactNode }) {
  const apiOptions = useMemo(
    () => ({ apiUrl: '/api/cube', credentials: 'same-origin' as const, headers: project ? { 'X-Houston-Project': project } : undefined }),
    [project],
  )
  // one provider (and query client) per scope, so a scope change never serves the other scope's cached results
  return (
    <CubeProvider key={project ?? 'cross'} apiOptions={apiOptions} features={features} dashboardModes={MODES} locale="en-GB">
      {children}
    </CubeProvider>
  )
}
