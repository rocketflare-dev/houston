import { create } from 'zustand'
import type { ProjectRef, User } from '../../shared/types'
import { api } from '../lib/api'

const PROJECT_KEY = 'hs:project'

type Session = {
  user: User | null
  loaded: boolean
  projects: ProjectRef[]
  /** slug of the project the explorer pages look at */
  current: string | null
  load(): Promise<void>
  loadProjects(): Promise<void>
  setCurrent(slug: string): void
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
    set({ projects, current: projects.some((p) => p.slug === cur) ? cur : (projects[0]?.slug ?? null) })
  },
  setCurrent(slug) {
    localStorage.setItem(PROJECT_KEY, slug)
    set({ current: slug })
  },
  async logout() {
    await api('/auth/logout', { body: {} }).catch(() => {})
    set({ user: null, projects: [] })
  },
}))
