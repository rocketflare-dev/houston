// The semantic layer: cube_meta, cube_query, cube_sql, cube_explain. Without a project they cover every one.
import { flag, json, text, tool } from '../tool'

const scope = { project: text('only this project (slug); every project without it').optional() }
const queryArg = {
  query: json('e.g. {"measures":["Spans.p95DurationMs"],"dimensions":["Spans.service"],"filters":[{"member":"Spans.kind","operator":"equals","values":["SERVER"]}],"timeDimensions":[{"dimension":"Spans.ts","granularity":"hour","dateRange":"last 7 days"}]}'),
}
const headers = (a: { project?: string }): Record<string, string> => (a.project ? { 'X-Houston-Project': a.project } : {})

export const cubeTools = [
  tool({
    name: 'cube_meta',
    title: 'Cubes: members',
    description: 'The Logs, Spans and Metrics cubes with every measure and dimension. Call it once before writing a cube_query.',
    input: scope,
    writes: false,
    run: (api, a) => api.request('GET', '/api/cube/meta', { headers: headers(a) }),
  }),
  tool({
    name: 'cube_query',
    title: 'Cubes: query',
    description:
      'Runs a drizzle-cube query. Use it for metrics (filter on Metrics.name), for a number across projects (dimension Spans.project), and for time series; for one project’s logs and spans, count and agg are simpler. Give a dateRange of at most 30 days (default the last 24 h).',
    input: { ...queryArg, ...scope, no_cache: flag('skip the cached result (kept 1 min to 1 h)').optional() },
    writes: false,
    run: (api, a) => api.request('POST', '/api/cube/load', { body: { query: a.query }, headers: { ...headers(a), ...(a.no_cache && { 'x-cache-control': 'no-cache' }) } }),
  }),
  tool({
    name: 'cube_sql',
    title: 'Cubes: SQL',
    description: 'The SQL a cube query would run; runs nothing. For checking a query that gives unexpected numbers.',
    input: { ...queryArg, ...scope, analysis: flag('the dry run instead: validity, cubes used, complexity and the SQL').optional() },
    writes: false,
    run: (api, a) =>
      a.analysis
        ? api.request('POST', '/api/cube/dry-run', { body: { query: a.query }, headers: headers(a) })
        : api.request('GET', '/api/cube/sql', { query: { query: JSON.stringify(a.query) }, headers: headers(a) }),
  }),
  tool({
    name: 'cube_explain',
    title: 'Cubes: query plan',
    description: 'The database’s plan for a cube query; reads no data. For a query that is slow.',
    input: { ...queryArg, ...scope },
    writes: false,
    run: (api, a) => api.request('POST', '/api/cube/explain', { body: { query: a.query }, headers: headers(a) }),
  }),
]
