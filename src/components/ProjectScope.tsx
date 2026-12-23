// Around every page that looks at a project (App.tsx says which, and how): keeps `?project=` and the switcher in step,
// gives the page its project (lib/project.ts), and asks for one when all of them are selected and the page needs one.
import { useEffect, useRef, type ReactNode } from 'react'
import { decideProject, type ProjectPage } from '../../shared/project-scope'
import { ProjectContext } from '../lib/project'
import { navigate, useSearch } from '../lib/router'
import { useSession } from '../store/session'
import { PickProject } from './PickProject'
import { Loading } from './States'

export type PageProject = {
  page: ProjectPage
  /** the title while it asks for a project: the page's name, or an item's list */
  title: string
  /** an item's list page */
  list?: string
}

/** The same address with another project, replacing this one: back doesn't flip projects. */
function writeProject(project: string) {
  const p = new URLSearchParams(location.search)
  p.set('project', project)
  navigate(`${location.pathname}?${p}`, true)
}

export function ProjectScope({ page, title, list, children }: PageProject & { children: ReactNode }) {
  const url = new URLSearchParams(useSearch()).get('project')
  const { current: stored, projects, setCurrent } = useSession()
  const previous = useRef(stored)
  const d = decideProject({ page, url, stored, previous: previous.current, projects: projects.map((p) => p.slug) })
  useEffect(() => {
    previous.current = stored
    if (d.store !== undefined) setCurrent(d.store)
    if (d.url !== undefined) writeProject(d.url)
  }, [stored, url, d.store, d.url, setCurrent])

  // an item's project goes in the URL only, so "All projects" stays selected
  if (d.pick) return <PickProject title={title} list={list} onPick={page === 'item' ? writeProject : setCurrent} />
  // the project list is still loading; with no selection at all, the page says so itself
  if (d.show === null && stored !== null) return <Loading />
  return <ProjectContext.Provider value={d.show}>{children}</ProjectContext.Provider>
}
