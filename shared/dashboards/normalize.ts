// The top bar owns a dashboard's time (the cube window, X-Houston-Range), so a saved dashboard states none of its own:
// `ownTimeless` drops date-range filters and `dateRange`s from portlet queries and time filters from the dashboard's
// filters (with their mappings), whatever wrote the config: the notebook agent's save_as_dashboard, an import, an edit.
import type { DashboardConfig } from 'drizzle-cube/client'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

/** Operators that state a time range: the window replaces them. */
const RANGE_OPS = new Set(['inDateRange', 'notInDateRange'])

/** A filter list without range filters; and/or groups left empty go too. */
function stripFilters(filters: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const f of filters) {
    if (!isObj(f)) {
      out.push(f)
      continue
    }
    if (typeof f.operator === 'string' && RANGE_OPS.has(f.operator)) continue
    let g: Obj = f
    let empty = false
    for (const k of ['and', 'or'] as const) {
      if (!Array.isArray(f[k])) continue
      const inner = stripFilters(f[k] as unknown[])
      if (!inner.length) empty = true
      g = { ...g, [k]: inner }
    }
    if (!empty) out.push(g)
  }
  return out
}

/** A regular query (or a multi-query's parts) without a stated range. Funnel, flow and retention are left as they are. */
export function timelessQuery(q: unknown): unknown {
  if (!isObj(q)) return q
  if (Array.isArray(q.queries)) return { ...q, queries: q.queries.map(timelessQuery) }
  if (q.funnel || q.flow || q.retention) return q
  const out: Obj = { ...q }
  if (Array.isArray(q.timeDimensions))
    out.timeDimensions = q.timeDimensions.map((td) => {
      if (!isObj(td) || !('dateRange' in td)) return td
      const { dateRange: _, ...rest } = td
      return rest
    })
  if (Array.isArray(q.filters)) {
    const f = stripFilters(q.filters)
    if (f.length) out.filters = f
    else delete out.filters
  }
  return out
}

type DashFilter = NonNullable<DashboardConfig['filters']>[number]
type Analysis = NonNullable<DashboardConfig['portlets'][number]['analysisConfig']>

/** A dashboard filter on time: the universal time filter, or any date operator. */
const DATE_OPS = new Set([...RANGE_OPS, 'beforeDate', 'afterDate', 'beforeOrOnDate', 'afterOrOnDate'])
const isTimeFilter = (f: DashFilter) =>
  !!(f as { isUniversalTime?: boolean }).isUniversalTime || DATE_OPS.has(String((f.filter as { operator?: unknown } | undefined)?.operator))

/** The config with no time of its own (see the file comment); mappings to filters it doesn't have are dropped too. */
export function ownTimeless(config: DashboardConfig): DashboardConfig {
  const filters = (config.filters ?? []).filter((f) => !isTimeFilter(f))
  const ids = new Set(filters.map((f) => f.id))
  const portlets = config.portlets.map((p) => {
    const out = { ...p } as typeof p & { query?: unknown }
    const a = p.analysisConfig
    if (a && isObj(a.query)) out.analysisConfig = { ...a, query: timelessQuery(a.query) } as Analysis
    // the legacy shape keeps the query as a JSON string
    if (typeof out.query === 'string') {
      try {
        out.query = JSON.stringify(timelessQuery(JSON.parse(out.query)))
      } catch {
        // left as is: drizzle-cube reports it on the card
      }
    }
    if (p.dashboardFilterMapping) out.dashboardFilterMapping = p.dashboardFilterMapping.filter((m) => ids.has(typeof m === 'string' ? m : m.filterId))
    return out
  })
  return { ...config, portlets, ...(config.filters ? { filters } : {}) }
}
