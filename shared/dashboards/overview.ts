// "Houston overview": the cross-project dashboard houston ships (dashboards.builtin = 'overview'), and the config a
// new dashboard starts from. Built on the cube members listed in worker/lib/cube/CLAUDE.md; overview.test.ts (in
// worker/lib/cube/) fails when one goes missing. Time: no date set = the server's default window, the last 24 h.
import type { ChartAxisConfig, ChartDisplayConfig, ChartType, CubeQuery, DashboardConfig, PortletConfig } from 'drizzle-cube/client'

type DashboardFilter = NonNullable<DashboardConfig['filters']>[number]

export const OVERVIEW_BUILTIN = 'overview'
export const OVERVIEW_NAME = 'Houston overview'
export const OVERVIEW_DESCRIPTION = 'Requests, latency, errors, logs, SQL and gen AI across every project.'
/** The palette registered from the houston series tokens (src/components/CubeRoot.tsx). */
export const HOUSTON_PALETTE = 'houston'
export const REFRESH_SECONDS = 300

type Cube = 'Spans' | 'Logs' | 'Metrics'

/** The dashboard filters: project, service and env. The time range is houston's (the top bar), sent as the cube
 * request's window (X-Houston-Range), so no portlet states one. */
const FILTERS: DashboardFilter[] = [
  { id: 'project', label: 'Project', filter: { member: 'Spans.project', operator: 'equals', values: [] } },
  { id: 'service', label: 'Service', filter: { member: 'Spans.service', operator: 'equals', values: [] } },
  { id: 'env', label: 'Env', filter: { member: 'Spans.env', operator: 'equals', values: [] } },
]

/** Every dashboard filter, its member moved onto the portlet's cube. */
const mapping = (cube: Cube) => ['project', 'service', 'env'].map((f) => ({ filterId: f, member: `${cube}.${f}` }))

type Spec = {
  id: string
  title: string
  cube: Cube
  chart: ChartType
  query: CubeQuery
  axes?: ChartAxisConfig
  display?: ChartDisplayConfig
  table?: boolean
  x: number
  y: number
  w: number
  h: number
}

function portlet(s: Spec): PortletConfig {
  return {
    id: s.id,
    title: s.title,
    analysisConfig: {
      version: 1,
      analysisType: 'query',
      activeView: s.table ? 'table' : 'chart',
      charts: { query: { chartType: s.chart, chartConfig: s.axes ?? {}, displayConfig: s.display ?? {} } },
      query: s.query,
    },
    dashboardFilterMapping: mapping(s.cube),
    x: s.x,
    y: s.y,
    w: s.w,
    h: s.h,
  }
}

/** The whole window (no granularity). */
const span = (cube: Cube) => [{ dimension: `${cube}.ts` }]
/** Saved as hourly; the dashboard's autoGranularity picks the real one from the window at query time. */
const hourly = (cube: Cube) => [{ dimension: `${cube}.ts`, granularity: 'hour' }]
const server = [{ member: 'Spans.kind', operator: 'equals' as const, values: ['SERVER'] }]

// the metrics the Workers client sends (otel/src/metrics.ts)
const HTTP_DURATION = 'http.server.request.duration'
const DB_DURATION = 'db.client.operation.duration'
const GEN_AI_DURATION = 'gen_ai.client.operation.duration'
const TOKEN_USAGE = 'gen_ai.client.token.usage'
const COST = 'houston.gen_ai.cost'
const metric = (name: string) => ({ member: 'Metrics.name', operator: 'equals' as const, values: [name] })

/**
 * Log lines by severity as one measure per tone (shared/colors.ts severityTone), so the series are fixed and in this
 * order whatever the data: errors at the bottom of the stack. drizzle-cube's bar, line and area charts colour a
 * series by its index in the dashboard palette only (they ignore `displayConfig.colors`, and there is no map from a
 * series to a colour), so the state colours can't be used: the order puts WARN on the palette's amber.
 */
const SEVERITY_MEASURES = ['Logs.severityError', 'Logs.severityWarn', 'Logs.severityInfo', 'Logs.severityDebug']

/** 1.5 row units (120 px): the compact KPI layout (label, 30 px value) plus the card padding; rows keep the fraction */
const KPI_H = 1.5
const ms = { label: 'ms' }

function kpi(id: string, title: string, cube: Cube, measure: string, x: number, display: ChartDisplayConfig = {}, filters?: CubeQuery['filters'], y = 0): PortletConfig {
  return portlet({
    id,
    title,
    cube,
    chart: 'kpiNumber',
    query: { measures: [measure], timeDimensions: span(cube), ...(filters ? { filters } : {}) },
    axes: { yAxis: [measure] },
    // a metric strip: no card header, a small label (the measure's title) over a fixed-size value
    display: { layout: 'compact', hideHeader: true, decimals: 0, ...display },
    x,
    y,
    w: 2,
    h: KPI_H,
  })
}

const PORTLETS: PortletConfig[] = [
  // 1. KPIs
  kpi('kpi-requests', 'Requests', 'Spans', 'Spans.requests', 0),
  kpi('kpi-error-rate', 'Error rate', 'Spans', 'Spans.errorPercent', 2, { decimals: 2, suffix: '%' }),
  kpi('kpi-p95', 'p95 latency', 'Spans', 'Spans.p95DurationMs', 4, { suffix: 'ms' }, server),
  kpi('kpi-logs', 'Log lines', 'Logs', 'Logs.count', 6),
  kpi('kpi-error-logs', 'Error logs', 'Logs', 'Logs.errorCount', 8),
  kpi('kpi-services', 'Services', 'Spans', 'Spans.services', 10),

  // 2. traffic and latency
  portlet({
    id: 'requests-by-project',
    title: 'Requests by project',
    cube: 'Spans',
    chart: 'area',
    query: { measures: ['Spans.requests'], dimensions: ['Spans.project'], timeDimensions: hourly('Spans') },
    axes: { xAxis: ['Spans.ts'], yAxis: ['Spans.requests'], series: ['Spans.project'] },
    display: { showLegend: true, stackType: 'normal' },
    x: 0,
    y: 2,
    w: 6,
    h: 4,
  }),
  portlet({
    id: 'latency',
    title: 'Request latency',
    cube: 'Spans',
    chart: 'line',
    query: { measures: ['Spans.p50DurationMs', 'Spans.p95DurationMs', 'Spans.p99DurationMs'], timeDimensions: hourly('Spans'), filters: server },
    axes: { xAxis: ['Spans.ts'], yAxis: ['Spans.p50DurationMs', 'Spans.p95DurationMs', 'Spans.p99DurationMs'] },
    display: { showLegend: true, showPoints: false, leftYAxisFormat: ms },
    x: 6,
    y: 2,
    w: 6,
    h: 4,
  }),

  // 3. errors
  portlet({
    id: 'error-rate-by-service',
    title: 'Span error rate by service (%)',
    cube: 'Spans',
    chart: 'line',
    query: { measures: ['Spans.errorPercent'], dimensions: ['Spans.service'], timeDimensions: hourly('Spans') },
    axes: { xAxis: ['Spans.ts'], yAxis: ['Spans.errorPercent'], series: ['Spans.service'] },
    display: { showLegend: true, showPoints: false, leftYAxisFormat: { label: '%' } },
    x: 0,
    y: 6,
    w: 6,
    h: 4,
  }),
  portlet({
    id: 'logs-by-severity',
    title: 'Log lines by severity',
    cube: 'Logs',
    chart: 'bar',
    query: { measures: SEVERITY_MEASURES, timeDimensions: hourly('Logs') },
    axes: { xAxis: ['Logs.ts'], yAxis: SEVERITY_MEASURES },
    display: { showLegend: true, stackType: 'normal' },
    x: 6,
    y: 6,
    w: 6,
    h: 4,
  }),

  // 4. hot spots
  portlet({
    id: 'top-services',
    title: 'Top services',
    cube: 'Spans',
    chart: 'table',
    query: {
      measures: ['Spans.requests', 'Spans.errorPercent', 'Spans.p95DurationMs'],
      dimensions: ['Spans.project', 'Spans.service'],
      timeDimensions: span('Spans'),
      order: { 'Spans.requests': 'desc' },
      limit: 10,
    },
    axes: { xAxis: ['Spans.project', 'Spans.service'], yAxis: ['Spans.requests', 'Spans.errorPercent', 'Spans.p95DurationMs'] },
    table: true,
    x: 0,
    y: 10,
    w: 6,
    h: 5,
  }),
  portlet({
    id: 'slowest-routes',
    title: 'Slowest routes (p95, ms)',
    cube: 'Spans',
    chart: 'bar',
    query: {
      measures: ['Spans.p95DurationMs'],
      dimensions: ['Spans.httpRoute'],
      timeDimensions: span('Spans'),
      filters: [...server, { member: 'Spans.httpRoute', operator: 'set', values: [] }],
      order: { 'Spans.p95DurationMs': 'desc' },
      limit: 10,
    },
    axes: { xAxis: ['Spans.httpRoute'], yAxis: ['Spans.p95DurationMs'] },
    display: { showLegend: false, showAllXLabels: true },
    x: 6,
    y: 10,
    w: 6,
    h: 5,
  }),

  // 5. request duration from the Workers client's metrics
  portlet({
    id: 'request-duration-by-route',
    title: 'Request duration avg by route (ms)',
    cube: 'Metrics',
    chart: 'line',
    query: {
      measures: ['Metrics.histogramAvgMs'],
      dimensions: ['Metrics.httpRoute'],
      timeDimensions: hourly('Metrics'),
      filters: [metric(HTTP_DURATION), { member: 'Metrics.httpRoute', operator: 'set', values: [] }],
    },
    axes: { xAxis: ['Metrics.ts'], yAxis: ['Metrics.histogramAvgMs'], series: ['Metrics.httpRoute'] },
    display: { showLegend: true, showPoints: false, leftYAxisFormat: ms },
    x: 0,
    y: 15,
    w: 12,
    h: 5,
  }),

  // 6. gen AI and SQL: KPIs
  // (each measure is filtered to its metric in the cube; the compact KPI's label is the measure's title)
  kpi('kpi-ai-cost', 'Cost (USD)', 'Metrics', 'Metrics.cost', 0, { decimals: 3, prefix: '$' }, [metric(COST)], 20),
  kpi('kpi-ai-tokens', 'Tokens', 'Metrics', 'Metrics.tokens', 2, {}, [metric(TOKEN_USAGE)], 20),
  kpi('kpi-ai-calls', 'Gen AI calls', 'Metrics', 'Metrics.genAiCalls', 4, {}, [metric(GEN_AI_DURATION)], 20),
  kpi('kpi-ai-avg', 'Gen AI avg', 'Metrics', 'Metrics.genAiAvgMs', 6, { suffix: 'ms' }, [metric(GEN_AI_DURATION)], 20),
  kpi('kpi-sql-ops', 'SQL queries', 'Metrics', 'Metrics.sqlOperations', 8, {}, [metric(DB_DURATION)], 20),
  kpi('kpi-sql-avg', 'SQL avg', 'Metrics', 'Metrics.sqlAvgMs', 10, { decimals: 1, suffix: 'ms' }, [metric(DB_DURATION)], 20),

  // 7. gen AI and SQL: durations
  portlet({
    id: 'sql-duration-by-operation',
    title: 'SQL duration avg by operation (ms)',
    cube: 'Metrics',
    chart: 'line',
    query: { measures: ['Metrics.sqlAvgMs'], dimensions: ['Metrics.dbOperation'], timeDimensions: hourly('Metrics'), filters: [metric(DB_DURATION)] },
    axes: { xAxis: ['Metrics.ts'], yAxis: ['Metrics.sqlAvgMs'], series: ['Metrics.dbOperation'] },
    display: { showLegend: true, showPoints: false, leftYAxisFormat: ms },
    x: 0,
    y: 22,
    w: 6,
    h: 5,
  }),
  portlet({
    id: 'ai-duration-by-model',
    title: 'Gen AI duration avg by model (ms)',
    cube: 'Metrics',
    chart: 'line',
    query: { measures: ['Metrics.genAiAvgMs'], dimensions: ['Metrics.genAiModel'], timeDimensions: hourly('Metrics'), filters: [metric(GEN_AI_DURATION)] },
    axes: { xAxis: ['Metrics.ts'], yAxis: ['Metrics.genAiAvgMs'], series: ['Metrics.genAiModel'] },
    display: { showLegend: true, showPoints: false, leftYAxisFormat: ms },
    x: 6,
    y: 22,
    w: 6,
    h: 5,
  }),

  // 8. gen AI: tokens and cost by model
  portlet({
    id: 'ai-tokens-by-model',
    title: 'Tokens by model',
    cube: 'Metrics',
    chart: 'bar',
    query: {
      measures: ['Metrics.tokens'],
      dimensions: ['Metrics.genAiModel', 'Metrics.tokenType'],
      timeDimensions: span('Metrics'),
      filters: [metric(TOKEN_USAGE)],
      order: { 'Metrics.tokens': 'desc' },
      limit: 20,
    },
    axes: { xAxis: ['Metrics.genAiModel'], yAxis: ['Metrics.tokens'], series: ['Metrics.tokenType'] },
    display: { showLegend: true, stackType: 'normal', showAllXLabels: true },
    x: 0,
    y: 27,
    w: 6,
    h: 5,
  }),
  portlet({
    id: 'ai-cost-by-model',
    title: 'Gen AI cost by model (USD)',
    cube: 'Metrics',
    chart: 'bar',
    query: {
      measures: ['Metrics.cost'],
      dimensions: ['Metrics.genAiModel'],
      timeDimensions: span('Metrics'),
      filters: [metric(COST)],
      order: { 'Metrics.cost': 'desc' },
      limit: 10,
    },
    axes: { xAxis: ['Metrics.genAiModel'], yAxis: ['Metrics.cost'] },
    display: { showLegend: false, showAllXLabels: true, leftYAxisFormat: { label: 'USD', decimals: 4 } },
    x: 6,
    y: 27,
    w: 6,
    h: 5,
  }),
]

/** Rows for the rows layout, from the portlets' grid positions (one row per y). */
function rowsOf(portlets: PortletConfig[]): NonNullable<DashboardConfig['rows']> {
  const ys = [...new Set(portlets.map((p) => p.y))].sort((a, b) => a - b)
  return ys.map((y) => {
    const inRow = portlets.filter((p) => p.y === y).sort((a, b) => a.x - b.x)
    return { id: `row-${y}`, h: Math.max(...inRow.map((p) => p.h)), columns: inRow.map((p) => ({ portletId: p.id, w: p.w })) }
  })
}

/** A fresh copy each call: callers may mutate it. */
export function overviewConfig(): DashboardConfig {
  const portlets = structuredClone(PORTLETS)
  return {
    portlets,
    layoutMode: 'rows',
    rows: rowsOf(portlets),
    colorPalette: HOUSTON_PALETTE,
    filters: structuredClone(FILTERS),
    refresh: { intervalSeconds: REFRESH_SECONDS, pauseWhenHidden: true },
  }
}

/** What a new dashboard starts from: no portlets, no filters, houston's palette. */
export function newDashboardConfig(): DashboardConfig {
  return {
    portlets: [],
    layoutMode: 'rows',
    rows: [],
    colorPalette: HOUSTON_PALETTE,
    filters: [],
    refresh: { intervalSeconds: REFRESH_SECONDS, pauseWhenHidden: true },
  }
}

/** Every cube member a dashboard config names: measures, dimensions, time dimensions, filters, order, axes, mappings. */
export function configMembers(config: DashboardConfig): string[] {
  const out = new Set<string>()
  const filter = (f: unknown): void => {
    if (!f || typeof f !== 'object') return
    const o = f as { member?: unknown; filters?: unknown; and?: unknown; or?: unknown }
    if (typeof o.member === 'string') out.add(o.member)
    for (const g of [o.filters, o.and, o.or]) if (Array.isArray(g)) g.forEach(filter)
  }
  for (const df of config.filters ?? []) filter(df.filter)
  for (const p of config.portlets) {
    for (const m of p.dashboardFilterMapping ?? []) if (typeof m === 'object' && m.member) out.add(m.member)
    const a = p.analysisConfig
    if (!a || a.analysisType !== 'query') continue
    const queries = 'queries' in a.query ? a.query.queries : [a.query]
    for (const q of queries) {
      q.measures?.forEach((m) => out.add(m))
      q.dimensions?.forEach((m) => out.add(m))
      q.timeDimensions?.forEach((t) => out.add(t.dimension))
      q.filters?.forEach(filter)
      Object.keys(q.order ?? {}).forEach((m) => out.add(m))
    }
    for (const c of Object.values(a.charts)) {
      const ax = c?.chartConfig ?? {}
      for (const list of [ax.xAxis, ax.yAxis, ax.series]) list?.forEach((m) => out.add(m))
    }
  }
  return [...out].sort()
}
