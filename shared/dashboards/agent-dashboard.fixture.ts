// A dashboard as the notebook agent's save_as_dashboard writes it (captured in dev, trimmed, ids made up): section
// headers as markdown, a universal time filter on `Spans.ts` mapped onto every chart, and a time series. The time
// filter carries the window the agent was given; `RELATIVE` swaps in 'last 24 hours', which drizzle-cube refuses.
import type { DashboardConfig } from 'drizzle-cube/client'

const md = (id: string, content: string, y: number) => ({
  id,
  title: content.replace(/^#+\s*/, ''),
  analysisConfig: {
    version: 1,
    analysisType: 'query',
    activeView: 'chart',
    charts: { query: { chartType: 'markdown', chartConfig: {}, displayConfig: { content, hideHeader: true, transparentBackground: true, autoHeight: true } } },
    query: {},
  },
  w: 12,
  h: 1,
  x: 0,
  y,
})

const bar = (id: string, title: string, query: Record<string, unknown>, x: number, y: number, mapping: unknown[]) => ({
  id,
  title,
  analysisConfig: {
    version: 1,
    analysisType: 'query',
    activeView: 'chart',
    charts: { query: { chartType: 'bar', chartConfig: { xAxis: ['Spans.httpRoute'], yAxis: (query.measures as string[]).slice(0, 1) }, displayConfig: { orientation: 'horizontal' } } },
    query,
  },
  dashboardFilterMapping: mapping,
  w: 6,
  h: 4,
  x,
  y,
})

export function agentDashboard(range: string[] = ['2026-01-01T12:00:00Z', '2026-01-02T12:01:00Z']): DashboardConfig {
  return {
    portlets: [
      md('header-latency', '## Latency', 0),
      bar(
        'p95-latency',
        'p95 latency by route (ms)',
        { measures: ['Spans.p95DurationMs', 'Spans.avgDurationMs'], dimensions: ['Spans.httpRoute'], order: { 'Spans.p95DurationMs': 'desc' }, limit: 12 },
        0,
        1,
        [{ filterId: 'time-range', member: 'Spans.ts' }, 'service', 'route'],
      ),
      bar(
        'error-rate',
        'Error rate by route (%)',
        {
          measures: ['Spans.errorPercent', 'Spans.errorCount'],
          dimensions: ['Spans.httpRoute'],
          filters: [
            { member: 'Spans.ts', operator: 'inDateRange', values: range },
            { member: 'Spans.httpRoute', operator: 'set' },
          ],
          limit: 12,
        },
        6,
        1,
        [{ filterId: 'time-range', member: 'Spans.ts' }, 'service', 'route'],
      ),
      {
        id: 'volume-by-hour',
        title: 'Requests and errors per hour',
        analysisConfig: {
          version: 1,
          analysisType: 'query',
          activeView: 'chart',
          charts: { query: { chartType: 'area', chartConfig: { xAxis: ['Spans.ts'], yAxis: ['Spans.requests', 'Spans.errorCount'] }, displayConfig: {} } },
          query: { measures: ['Spans.requests', 'Spans.errorCount'], timeDimensions: [{ dimension: 'Spans.ts', granularity: 'hour', dateRange: range.length === 1 ? range[0] : range }] },
        },
        dashboardFilterMapping: ['time-range', 'service'],
        w: 12,
        h: 4,
        x: 0,
        y: 5,
      },
    ],
    filters: [
      { id: 'time-range', label: 'Time range', isUniversalTime: true, filter: { member: 'Spans.ts', operator: 'inDateRange', values: range } },
      { id: 'service', label: 'Service', filter: { member: 'Spans.service', operator: 'in' } },
      { id: 'route', label: 'Route', filter: { member: 'Spans.httpRoute', operator: 'in' } },
    ],
    colorPalette: 'default',
  } as unknown as DashboardConfig
}

export const RELATIVE = ['last 24 hours']
