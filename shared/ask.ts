// "Describe what you want to see": what the page sends to POST /api/query/ask, and how a proposal lands on the page.
import type { QueryInput } from './query/ast.ts'
import { aggQuery, rowsQuery, stateFromQuery, type ExplorerState } from './query/url.ts'

export const MAX_QUESTION = 500

export type AskPage = 'explorer' | 'tail'

/** Nothing narrowed yet: no filters, search or aggregate. */
export const isBlank = (st: ExplorerState) => !st.filters.length && !st.search && !st.agg

/**
 * The request body. The page's query goes as `current` so a question can refine it; a blank page sends only its
 * range (and lets the model pick logs or spans). The tail has no range of its own.
 */
export function askBody(st: ExplorerState, question: string, timeZone: string, page: AskPage = 'explorer'): { question: string; timeZone: string; current?: QueryInput; timeRange?: QueryInput['timeRange'] } {
  const q = question.trim().slice(0, MAX_QUESTION)
  const range = page === 'tail' ? { last: '15m' } : st.range
  if (isBlank(st)) return { question: q, timeZone, ...(page === 'explorer' && { timeRange: range }) }
  const { limit: _l, ...current } = st.agg ? aggQuery(st) : rowsQuery(st)
  return { question: q, timeZone, current: { ...current, timeRange: range } }
}

/** The proposal as page state (project kept). On the tail, only what the tail uses. */
export function proposalState(q: QueryInput, project: string | undefined, page: AskPage = 'explorer'): ExplorerState {
  const st = stateFromQuery(q, project)
  return page === 'tail' ? { ...st, agg: undefined, groupBy: [] } : st
}

/** What a proposal leaves out on the tail (it shows events as they arrive, over no range). */
export const tailDrops = (q: QueryInput): string[] => [...(q.agg ? ['the aggregate'] : []), ...(q.groupBy?.length ? ['the grouping'] : [])]
