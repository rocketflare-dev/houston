// What the pages that judge a project's work (Database, AI) share: a sort and a text filter in the URL, and the
// longest range their APIs take. Pure; each page's own state is in db-view.ts and llm-view.ts.
import { ALL_PROJECTS } from './project-scope.ts'
import { durationMs, type TimeRange } from './query/ast.ts'
import { isSlug } from './slug.ts'

/** `reverse`: the other way round than the sort's own order. */
export type SortState<S extends string> = { sort: S; reverse: boolean }

export const isOneOf = <T extends string>(all: readonly T[], v: string): v is T => (all as readonly string[]).includes(v)

/** `?sort=p95`, or `-p95` for the other way round; anything unknown gives `fallback`. */
export function parseSort<S extends string>(param: string | null, all: readonly S[], fallback: S): SortState<S> {
  const by = (param ?? '').replace(/^-/, '')
  return isOneOf(all, by) ? { sort: by, reverse: param!.startsWith('-') } : { sort: fallback, reverse: false }
}
/** The parameter for a sort; empty for the default. */
export const sortParam = <S extends string>(v: SortState<S>, fallback: S) => (v.reverse ? `-${v.sort}` : v.sort === fallback ? '' : v.sort)

/** The sort a click on a column's header gives: that column, or the other way round when it is the one sorted by. */
export const nextSort = <S extends string>(v: SortState<S>, by: S): SortState<S> => ({ sort: by, reverse: v.sort === by && !v.reverse })

/** `search` with these parameters set, the empty ones taken out and the rest kept; without the `?`. */
export function withParams(search: string, values: Record<string, string>): string {
  const p = new URLSearchParams(search)
  for (const [k, v] of Object.entries(values)) v ? p.set(k, v) : p.delete(k)
  return p.toString()
}

/** The project of the row in the drawer (`?in=shop`), which a page of every project needs besides the row's id. */
export const parseIn = (p: URLSearchParams) => (isSlug(p.get('in')) ? p.get('in') : null)
/**
 * Whose row the drawer shows, on a page of `scope` (a slug, or every project): null for nobody's. A link's row is
 * another project's once the page has moved to a different one, and with every project an id alone names none.
 */
export function drawerProject(scope: string | null, of: string | null): string | null {
  if (scope === ALL_PROJECTS) return of
  return of === null || of === scope ? scope : null
}

/** Longest text a filter holds. */
export const MAX_TEXT = 100
/** Every word of `q` somewhere in `text`. */
export function matchesWords(text: string, q: string): boolean {
  const t = text.toLowerCase()
  return q.toLowerCase().split(/\s+/).every((w) => t.includes(w))
}

const WEEK_MS = 7 * 86400_000
/** The app's range as these pages can show it: the last 7 days of a longer one, with `cut`. */
export function capRange(r: TimeRange): { range: TimeRange; cut: boolean } {
  if ('last' in r) return durationMs(r.last) > WEEK_MS ? { range: { last: '7d' }, cut: true } : { range: r, cut: false }
  return r.to - r.from > WEEK_MS ? { range: { from: r.to - WEEK_MS, to: r.to }, cut: true } : { range: r, cut: false }
}
