// Dashboards and notebooks ("cube items"): the shapes the API, the SPA and the CLI share, the Mine / Others split,
// and what the commands' arguments ask of their routes.
import { CliSyntaxError } from './query/cli-filters.ts'
import type { ProjectRef } from './types.ts'

/** project: that project only; cross: every project. */
export type ItemScope = 'project' | 'cross'
export type ItemOwner = { id: string; email: string }

/** A list row: everything but the config. `project` null = cross-project; `createdBy` null = houston (builtin) or a deleted user. */
export type CubeItemSummary = {
  id: string
  name: string
  description: string | null
  project: ProjectRef | null
  builtin: string | null
  createdBy: ItemOwner | null
  createdAt: number
  updatedAt: number
}

export type CubeItem<C = unknown> = CubeItemSummary & { config: C }

export type OwnedLists<T> = { mine: T[]; others: T[] }

export const scopeOf = (i: Pick<CubeItemSummary, 'project'>): ItemScope => (i.project ? 'project' : 'cross')

/**
 * Splits rows into the user's own and everyone else's, each newest first; builtin rows (houston's, no owner) lead
 * Others. `owner` narrows to one side (the other is empty).
 */
export function groupByOwner<T extends Pick<CubeItemSummary, 'createdBy' | 'builtin' | 'updatedAt'>>(rows: T[], userId: string, owner: 'me' | 'others' | 'all' = 'all'): OwnedLists<T> {
  const newest = (a: T, b: T) => b.updatedAt - a.updatedAt
  const mine = owner === 'others' ? [] : rows.filter((r) => r.createdBy?.id === userId).sort(newest)
  const others =
    owner === 'me'
      ? []
      : rows
          .filter((r) => r.createdBy?.id !== userId)
          .sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin) || newest(a, b))
  return { mine, others }
}

/** The owner as shown on a row: "Houston" for builtin rows, the user's email, or "—" when the user is gone. */
export const ownerLabel = (i: Pick<CubeItemSummary, 'createdBy' | 'builtin'>) => (i.builtin ? 'Houston' : (i.createdBy?.email ?? '—'))

/** A notebook named after the question that starts it: one line, cut at a word near `max` with an ellipsis. */
export function nameFromQuestion(q: string, max = 80): string {
  const line = q.replace(/\s+/g, ' ').trim()
  if (line.length <= max) return line
  const cut = line.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:!?-]+$/, '') + '…'
}

/** A stated project, or `cross` → the body's projectId (absent: unchanged). */
export function scopeBody(project: string | undefined, o: { cross?: boolean }): { projectId?: string | null } {
  if (o.cross && project) throw new CliSyntaxError('Give --project or --cross, not both.')
  if (o.cross) return { projectId: null }
  return project ? { projectId: project } : {}
}

/** The list's query string: scope (a project: that project's items; cross: cross-project only) and owner. */
export function itemsQuery(project: string | undefined, o: { mine?: boolean; others?: boolean; cross?: boolean }): Record<string, string> {
  if (o.mine && o.others) throw new CliSyntaxError('Give --mine or --others, not both.')
  const s = scopeBody(project, o)
  return {
    ...(s.projectId && { scope: 'project', project: s.projectId }),
    ...(s.projectId === null && { scope: 'cross' }),
    ...(o.mine && { owner: 'me' }),
    ...(o.others && { owner: 'others' }),
  }
}

/** The body of a create or an update: what is stated, and the scope. Empty when nothing is. */
export const itemBody = (project: string | undefined, o: { name?: string; description?: string; config?: unknown; cross?: boolean }) => ({
  ...(o.name !== undefined && { name: o.name }),
  ...(o.description !== undefined && { description: o.description }),
  ...(o.config !== undefined && { config: o.config }),
  ...scopeBody(project, o),
})
