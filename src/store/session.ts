import { create } from 'zustand'
import { ALL_PROJECTS } from '../../shared/project-scope'
import type { ProjectRef, User } from '../../shared/types'
import { api } from '../lib/api'

const PROJECT_KEY = 'hs:project'

type Session = {
  user: User | null
  loaded: boolean
  projects: ProjectRef[]
  /** what the switcher holds: a project's slug, or ALL_PROJECTS. Pages read theirs through lib/project.ts */
  current: string | null
  load(): Promise<void>
  loadProjects(): Promise<void>
  setCurrent(project: string): void
  logout(): Promise<void>
}

export const useSession = create<Session>((set, get) => ({
  user: null,
  loaded: false,
  projects: [],
  current: localStorage.getItem(PROJECT_KEY),
  async load() {
    const { user } = await api<{ user: User | null }>('/auth/me').catch(() => ({ user: null }))
    set({ user, loaded: true })
    if (user) await get().loadProjects()
  },
  async loadProjects() {
    const { projects } = await api<{ projects: ProjectRef[] }>('/projects')
    const cur = get().current
    const keep = projects.some((p) => p.slug === cur) || (cur === ALL_PROJECTS && projects.length > 0)
    set({ projects, current: keep ? cur : (projects[0]?.slug ?? null) })
  },
  setCurrent(project) {
    localStorage.setItem(PROJECT_KEY, project)
    set({ current: project })
  },
  async logout() {
    await api('/auth/logout', { body: {} }).catch(() => {})
    set({ user: null, projects: [] })
  },
}))
