// The project a page looks at. components/ProjectScope.tsx decides it from `?project=` and the switcher
// (shared/project-scope.ts); pages read it here, never from the session store.
import { createContext, useContext } from 'react'
import { ALL_PROJECTS } from '../../shared/project-scope'

/** What the page shows: a slug, ALL_PROJECTS (list pages only), or null (no project yet). */
export const ProjectContext = createContext<string | null>(null)

/** List pages (Issues, Monitors, Dashboards, Notebooks, Database, AI): a slug, or ALL_PROJECTS. */
export const useProjectScope = (): string | null => useContext(ProjectContext)

/** Every other page: the project's slug, never ALL_PROJECTS. */
export function useProjectParam(): string | null {
  const scope = useContext(ProjectContext)
  return scope === ALL_PROJECTS ? null : scope
}
