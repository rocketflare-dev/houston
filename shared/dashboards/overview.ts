// "Houston overview": the cross-project dashboard houston ships (dashboards.builtin = 'overview'), and the config a
// new dashboard starts from. Built on the cube members listed in worker/lib/cube/CLAUDE.md; overview.test.ts (in
// worker/lib/cube/) fails when one goes missing. Time: no date set = the server's default window, the last 24 h.
import type { ChartAxisConfig, ChartDisplayConfig, ChartType, CubeQuery, DashboardConfig, PortletConfig } from 'drizzle-cube/client'

type DashboardFilter = NonNullable<DashboardConfig['filters']>[number]

export const OVERVIEW_BUILTIN = 'overview'
export const OVERVIEW_NAME = 'Houston overview'
export const OVERVIEW_DESCRIPTION = 'Requests, latency, errors, logs and metrics across every project.'
/** The palette registered from the houston series tokens (src/components/CubeRoot.tsx). */
export const HOUSTON_PALETTE = 'houston'
export const REFRESH_SECONDS = 300

type Cube = 'Spans' | 'Logs' | 'Metrics'

/** The dashboard filters: the time range (every portlet's time dimension) and project, service and env. */
const FILTERS: DashboardFilter[] = [
  { id: 'time', label: 'Time', isUniversalTime: true, filter: { member: 'Spans.ts', operator: 'inDateRange', values: [] } },
  { id: 'project', label: 'Project', filter: { member: 'Spans.project', operator: 'equals', values: [] } },
  { id: 'service', label: 'Service', filter: { member: 'Spans.service', operator: 'equals', values: [] } },
  { id: 'env', label: 'Env', filter: { member: 'Spans.env', operator: 'equals', values: [] } },
]

/** Every dashboard filter, its member moved onto the portlet's cube. */
const mapping = (cube: Cube) => ['time', ...['project', 'service', 'env'].map((f) => ({ filterId: f, member: `${cube}.${f}` }))]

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

/** The whole window (no granularity): the dashboard's time filter still reaches it. */
const span = (cube: Cube) => [{ dimension: `${cube}.ts` }]
const hourly = (cube: Cube) => [{ dimension: `${cube}.ts`, granularity: 'hour' }]
const server = [{ member: 'Spans.kind', operator: 'equals' as const, values: ['SERVER'] }]

/** 1.5 row units (120 px): the compact KPI layout (label, 30 px value) plus the card padding; rows keep the fraction */
const KPI_H = 1.5
const ms = { label: 'ms' }

function kpi(id: string, title: string, cube: Cube, measure: string, x: number, display: ChartDisplayConfig = {}, filters?: CubeQuery['filters']): PortletConfig {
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
    y: 0,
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
    display: { showLegend: true, leftYAxisFormat: ms },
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
    display: { showLegend: true, leftYAxisFormat: { label: '%' } },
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
    query: { measures: ['Logs.count'], dimensions: ['Logs.severity'], timeDimensions: hourly('Logs') },
    axes: { xAxis: ['Logs.ts'], yAxis: ['Logs.count'], series: ['Logs.severity'] },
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

  // 5. metrics
  portlet({
    id: 'metric-points',
    title: 'Metric data points by service',
    cube: 'Metrics',
    chart: 'area',
    query: { measures: ['Metrics.count'], dimensions: ['Metrics.service'], timeDimensions: hourly('Metrics') },
    axes: { xAxis: ['Metrics.ts'], yAxis: ['Metrics.count'], series: ['Metrics.service'] },
    display: { showLegend: true, stackType: 'normal' },
    x: 0,
    y: 15,
    w: 4,
    h: 5,
  }),
  portlet({
    id: 'top-metrics',
    title: 'Top metrics',
    cube: 'Metrics',
    chart: 'table',
    query: {
      measures: ['Metrics.count', 'Metrics.valueLast'],
      dimensions: ['Metrics.name', 'Metrics.type', 'Metrics.unit', 'Metrics.service'],
      timeDimensions: span('Metrics'),
      order: { 'Metrics.count': 'desc' },
      limit: 15,
    },
    axes: { xAxis: ['Metrics.name', 'Metrics.type', 'Metrics.unit', 'Metrics.service'], yAxis: ['Metrics.count', 'Metrics.valueLast'] },
    table: true,
    x: 4,
    y: 15,
    w: 4,
    h: 5,
  }),
  portlet({
    id: 'http-duration-metric',
    title: 'http.server.request.duration avg (ms) by service',
    cube: 'Metrics',
    chart: 'line',
    query: {
      measures: ['Metrics.histogramAvg'],
      dimensions: ['Metrics.service'],
      timeDimensions: hourly('Metrics'),
      filters: [{ member: 'Metrics.name', operator: 'equals', values: ['http.server.request.duration'] }],
    },
    axes: { xAxis: ['Metrics.ts'], yAxis: ['Metrics.histogramAvg'], series: ['Metrics.service'] },
    display: { showLegend: true, leftYAxisFormat: ms },
    x: 8,
    y: 15,
    w: 4,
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

/** What a new dashboard starts from: no portlets, the time filter (no date = the last 24 h), houston's palette. */
export function newDashboardConfig(): DashboardConfig {
  return {
    portlets: [],
    layoutMode: 'rows',
    rows: [],
    colorPalette: HOUSTON_PALETTE,
    filters: [structuredClone(FILTERS[0])],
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
