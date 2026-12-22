// Events (log records with an event_name) as the Events page shows them: links, the queries behind one event, and which
// attributes to break it down by.
import type { QueryInput, TimeRange } from './query/ast.ts'
import { fieldOptions } from './query/fields.ts'
import { withRange } from './query/range.ts'
import { defaultState, type ExplorerState } from './query/url.ts'

export const EVENTS_PATH = '/events'

/** Attributes that say who: unique counts are shown for the ones an event carries. */
export const IDENTITY_FIELDS = ['attr.user.id', 'attr.session.id'] as const

/** Columns worth breaking an event down by; the rest (ids, times, the name itself) aren't. */
const COLUMNS = ['service', 'env', 'service_version', 'severity', 'http_route', 'http_status', 'host']
const present = (v: unknown) => v !== undefined && v !== null && v !== ''

/** `/events`, or one event's page; `range` keeps the caller's window (absent = the remembered one). */
export function eventsHref(o: { project?: string | null; name?: string; by?: string; range?: TimeRange } = {}): string {
  const p = new URLSearchParams()
  if (o.project) p.set('project', o.project)
  if (o.name) p.set('name', o.name)
  if (o.by) p.set('by', o.by)
  const q = o.range ? withRange(p.toString(), o.range) : p.toString()
  return EVENTS_PATH + (q ? '?' + q : '')
}

/** The Explorer's state for one event: what its rows, counts and links are built from. */
export const eventState = (name: string, range: TimeRange, project?: string | null): ExplorerState => ({
  ...defaultState('logs'),
  ...(project && { project }),
  range,
  filters: [{ field: 'event_name', op: 'eq', value: name }],
})

/** What to break an event down by, from its rows: the event's own attributes first, then columns and resource keys. */
export function breakdownFields(rows: readonly Record<string, unknown>[]): string[] {
  const all = fieldOptions('logs', rows)
  return [...all.filter((f) => f.startsWith('attr.')), ...COLUMNS.filter((c) => rows.some((r) => present(r[c]))), ...all.filter((f) => f.startsWith('res.'))]
}

/** The identity attributes some row carries. */
export const identityFields = (rows: readonly Record<string, unknown>[]) => IDENTITY_FIELDS.filter((f) => fieldOptions('logs', rows).includes(f))

/** How many different values of a field an event had (approximate, as Basin counts them). */
export const uniqueQuery = (st: ExplorerState, field: string, range: TimeRange): QueryInput => ({ signal: 'logs', timeRange: range, filters: st.filters, agg: { fn: 'count_distinct', field }, limit: 1 })
