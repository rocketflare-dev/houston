// Client helpers for dashboards (and, in time, notebooks): the API paths, the last dashboard opened (the rail's
// Dashboards link goes back to it), and the item shapes from shared/cube-items.ts.
import type { CubeItem, CubeItemSummary, OwnedLists } from '../../shared/cube-items'
import { OVERVIEW_BUILTIN } from '../../shared/dashboards/overview'
import { api } from './api'

export type ItemKind = 'dashboards' | 'notebooks'
export type Lists = OwnedLists<CubeItemSummary>

const LAST_KEY = 'hs:dashboard'

export const dashboardsHref = () => `/dashboards/${localStorage.getItem(LAST_KEY) || OVERVIEW_BUILTIN}`
export const rememberDashboard = (id: string) => localStorage.setItem(LAST_KEY, id)
export const forgetDashboard = (id: string) => localStorage.getItem(LAST_KEY) === id && localStorage.removeItem(LAST_KEY)

export const itemHref = (kind: ItemKind, id: string) => `/${kind}/${id}`
const one = (kind: ItemKind) => (kind === 'dashboards' ? 'dashboard' : 'notebook')

export async function createItem<C>(kind: ItemKind, body: { name: string; projectId: string | null; config?: C }) {
  const r = await api<Record<string, CubeItem<C>>>(`/${kind}`, { body })
  return r[one(kind)]
}

export async function getItem<C>(kind: ItemKind, id: string, signal?: AbortSignal) {
  const r = await api<Record<string, CubeItem<C>>>(`/${kind}/${encodeURIComponent(id)}`, { signal })
  return r[one(kind)]
}

export async function patchItem<C>(kind: ItemKind, id: string, body: { name?: string; description?: string | null; projectId?: string | null; config?: C }) {
  const r = await api<Record<string, CubeItem<C>>>(`/${kind}/${encodeURIComponent(id)}`, { method: 'PATCH', body })
  return r[one(kind)]
}
