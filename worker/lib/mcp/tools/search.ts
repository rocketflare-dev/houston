// Search: logs, spans, events, count, agg, histogram, facets, services, trace, trace_errors, saved_list, saved_run, saved_save, saved_update,
// saved_delete, ask.
import type { QueryInput } from '../../../../shared/query/ast'
import { cliCommand, parseFieldList, parseTimeRange } from '../../../../shared/query/cli-filters'
import { aggFrom, askBody, checked, eventArgs, EVENTS_SINCE, findSaved, histogramFrom, LOOKBACK, pickRows, rowsFrom, savedPatch, savedQuery, signalOf, stateFrom, traceErrorsBody, traceParams, windowParams, withLimit, withWindow, type QueryArgs } from '../../../../shared/query/cli-query'
import type { RowsResponse, TraceResponse } from '../../../../shared/query/responses'
import type { ExplorerSignal } from '../../../../shared/query/url'
import type { Api } from '../api'
import { ToolApiError, ToolError } from '../errors'
import { commas, enc, filtersArg, flag, number, ON_REQUEST, projectArg, projectOf, searchArg, signalArg, strings, text, tool, windowArgs } from '../tool'

/** Rows a search gives unless asked for more. The CLI gives 100: here every row lands in a model's context. */
export const ROWS_LIMIT = 20

type SearchArgs = QueryArgs & { project?: string; filters?: string[] }

async function runQuery(api: Api, project: string, q: QueryInput, fields: string[] = []): Promise<RowsResponse> {
  return pickRows(q, await api.request<RowsResponse>('POST', '/api/query', { query: { project }, body: checked(q) }), fields)
}

function rows(api: Api, signal: ExplorerSignal, a: SearchArgs, filters = a.filters ?? []) {
  const o = { ...a, limit: a.limit ?? String(ROWS_LIMIT) }
  return runQuery(api, projectOf(a), rowsFrom(stateFrom(signal, filters, o), o), parseFieldList(signal, a.fields))
}

const aggregate = (api: Api, spec: string, a: SearchArgs) => runQuery(api, projectOf(a), aggFrom(stateFrom(signalOf(a.signal), a.filters ?? [], a, { agg: spec }), a))

type Saved = { id: string; name: string; query: QueryInput }
const savedList = (api: Api, project: string) => api.request<{ queries: Saved[] }>('GET', '/api/saved-queries', { query: { project } })

const limitArg = (def: number) => ({ limit: number(`rows (default ${def}, at most 1000)`).optional() })
const fieldsArg = { fields: commas('only these fields of each row, e.g. ts,service,body,attr.user.id').optional() }
const rowArgs = { ...projectArg, ...filtersArg, ...searchArg, ...windowArgs('15m'), ...limitArg(ROWS_LIMIT), ...fieldsArg }
/** The query a saved one holds, besides its signal and filters. */
const savedQueryArgs = {
  ...searchArg,
  ...windowArgs('15m'),
  agg: text('save an aggregate instead of rows, as agg’s fn: p95:duration_ns').optional(),
  by: commas('with agg: group by up to 3 fields').optional(),
  limit: number('rows or groups it gives (default 100, at most 1000)').optional(),
}
const groupBy = { by: commas('group by up to 3 fields, e.g. service,http_route').optional() }

export const searchTools = [
  tool({
    name: 'logs',
    title: 'Search logs',
    description: `Log records, newest first; ${ROWS_LIMIT} unless limit says otherwise. For how many or which, use count instead. Pass fields to keep rows small. A row’s trace_id and ts go to trace.`,
    input: rowArgs,
    writes: false,
    run: (api, a) => rows(api, 'logs', a),
  }),
  tool({
    name: 'spans',
    title: 'Search spans',
    description: `Spans, newest first; ${ROWS_LIMIT} unless limit says otherwise. Use it to find slow or failing requests, then trace with a row’s trace_id and ts. For latency or error rates use agg.`,
    input: { ...rowArgs, roots: flag('root spans only: one row per trace').optional() },
    writes: false,
    run: (api, a) => rows(api, 'spans', a),
  }),
  tool({
    name: 'events',
    title: 'Events',
    description: `Without name: the event names seen, with counts. With name: that event’s occurrences (${ROWS_LIMIT} unless limit says otherwise), e.g. deployment.finished for deploys. Covers the last ${EVENTS_SINCE} by default.`,
    input: { ...rowArgs, ...windowArgs(EVENTS_SINCE), name: text('one event; filters, search, limit and fields need it').optional() },
    writes: false,
    run: async (api, a) => {
      const o = withWindow(a, EVENTS_SINCE)
      if (a.name !== undefined) return rows(api, 'logs', o, eventArgs(a.name, a.filters ?? []))
      return api.request('GET', '/api/events', { query: { project: projectOf(a), ...windowParams(parseTimeRange(o)) } })
    },
  }),
  tool({
    name: 'count',
    title: 'Count',
    description: 'How many logs or spans match, in all or per value of up to 3 fields. The cheap first step for "how many", "which service" or "since which version".',
    input: { ...projectArg, ...filtersArg, ...groupBy, ...searchArg, ...signalArg, ...windowArgs('15m'), limit: number('groups (default 100)').optional() },
    writes: false,
    run: (api, a) => aggregate(api, 'count', a),
  }),
  tool({
    name: 'agg',
    title: 'Aggregate',
    description: 'One aggregate over logs or spans, in all or per group: latency percentiles, error ratios, averages, distinct counts. Durations are in ns.',
    input: {
      fn: text('count_distinct:<field>, avg|min|max|sum:<field>, p50|p90|p95|p99:<field>, error_ratio or count; e.g. p95:duration_ns with signal spans'),
      ...projectArg,
      ...filtersArg,
      ...groupBy,
      ...searchArg,
      ...signalArg,
      ...windowArgs('15m'),
      limit: number('groups (default 100)').optional(),
    },
    writes: false,
    run: (api, a) => aggregate(api, a.fn, a),
  }),
  tool({
    name: 'histogram',
    title: 'Histogram',
    description: 'Counts over time, stacked by severity (logs) or status (spans): when something started, or its shape. agg charts another aggregate.',
    input: {
      ...projectArg,
      ...filtersArg,
      ...searchArg,
      ...signalArg,
      ...windowArgs('15m'),
      by: text('stack by this field instead').optional(),
      agg: text('an aggregate instead of the count, as agg takes it').optional(),
      total: flag('one series, not stacked').optional(),
    },
    writes: false,
    run: (api, a) => {
      const q = histogramFrom(stateFrom(signalOf(a.signal), a.filters ?? [], a, { agg: a.agg }), a)
      return api.request('POST', '/api/query/histogram', { query: { project: projectOf(a) }, body: checked(q) })
    },
  }),
  tool({
    name: 'facets',
    title: 'Values of a field',
    description: 'The top 20 values of a field with counts. Use it to learn what to filter on (service names, environments, metric names) before searching.',
    input: { field: text('a column, attr.<key> or res.<key>'), ...projectArg, signal: text('logs (default), spans or metrics').optional(), window: text(`look back 1h, 24h, … (default ${LOOKBACK}, at most 7d)`).optional() },
    writes: false,
    run: (api, a) => api.request('GET', `/api/facets/${enc(a.field)}`, { query: { project: projectOf(a), signal: a.signal ?? 'logs', window: a.window ?? LOOKBACK } }),
  }),
  tool({
    name: 'services',
    title: 'Services',
    description: 'Every service in a project with its span count, errors, p50 and p95 latency, and log counts. The quickest view of which service is unhealthy.',
    input: { ...projectArg, window: text(`look back (default ${LOOKBACK}, at most 7d)`).optional() },
    writes: false,
    run: (api, a) => api.request('GET', '/api/services', { query: { project: projectOf(a), window: a.window ?? LOOKBACK } }),
  }),
  tool({
    name: 'trace',
    title: 'Trace',
    description: 'Every span of one trace, to see what a request did, where the time went and which span failed (status ERROR). Always pass ts: without it only the last hour is searched.',
    input: {
      trace_id: text('32 hex characters'),
      ...projectArg,
      ts: text('the ts of a log or span in the trace (ISO time or epoch ms); searches an hour either side').optional(),
      dur: number('with ts being the root span’s: its duration in ms, for a narrower search').optional(),
    },
    writes: false,
    run: async (api, a) => {
      const at = traceParams(a)
      return api.request<TraceResponse>('GET', `/api/traces/${enc(a.trace_id)}`, { query: { project: projectOf(a), ...at } }).catch((e: unknown) => {
        if (e instanceof ToolApiError && e.code === 'not_found') throw new ToolError('not_found', `No spans of trace ${a.trace_id} around ${a.ts ?? 'now'}.`, 'Pass ts, the time of a log or span from the trace; spans take a minute or two to be searchable.')
        throw e
      })
    },
  }),
  tool({
    name: 'trace_errors',
    title: 'Traces with errors',
    description: 'Which of these traces (at most 200) have a span with status ERROR.',
    input: { trace_ids: strings('trace ids'), ...projectArg, ...windowArgs('1h') },
    writes: false,
    run: (api, a) => api.request('POST', '/api/traces/errors', { query: { project: projectOf(a) }, body: traceErrorsBody(a.trace_ids, a) }),
  }),
  tool({
    name: 'saved_list',
    title: 'Saved queries',
    description: 'The team’s saved queries in a project. Run one with saved_run.',
    input: { ...projectArg },
    writes: false,
    run: (api, a) => savedList(api, projectOf(a)),
  }),
  tool({
    name: 'saved_run',
    title: 'Run a saved query',
    description: `Runs a saved query; its relative time range counts back from now. At most ${ROWS_LIMIT} rows unless limit says otherwise.`,
    input: { id_or_name: text('from saved_list'), ...projectArg, ...limitArg(ROWS_LIMIT), ...fieldsArg },
    writes: false,
    run: async (api, a) => {
      const project = projectOf(a)
      const s = findSaved((await savedList(api, project)).queries, a.id_or_name)
      if (!s) throw new ToolError('not_found', `No saved query ${a.id_or_name}.`, 'saved_list has them.')
      const limit = a.limit ?? (s.query.agg ? undefined : String(Math.min(s.query.limit ?? ROWS_LIMIT, ROWS_LIMIT)))
      return runQuery(api, project, withLimit(s.query, { limit }), parseFieldList(s.query.signal, a.fields))
    },
  }),
  tool({
    name: 'saved_save',
    title: 'Save a query',
    description: `Saves a query under a name in a project. Give the window as since, so that it counts back from whenever it is run. Run it with logs, spans or agg first. ${ON_REQUEST}`,
    input: { name: text('its name'), signal: text('logs or spans'), ...projectArg, ...filtersArg, ...savedQueryArgs },
    writes: true,
    run: (api, a) => api.request('POST', '/api/saved-queries', { query: { project: projectOf(a) }, body: { name: a.name, query: savedQuery(a.signal, a.filters ?? [], a) } }),
  }),
  tool({
    name: 'saved_update',
    title: 'Change a saved query',
    description: `Renames a saved query (name), or replaces its query: then signal is required, and the query is built from these arguments alone, keeping nothing of the old one. ${ON_REQUEST}`,
    input: { id: text('from saved_list'), ...projectArg, name: text('new name').optional(), signal: text('logs or spans: replaces the query').optional(), ...filtersArg, ...savedQueryArgs },
    writes: true,
    destructive: true,
    idempotent: true,
    run: async (api, a) => {
      // the command drops these without a word; a model would take the answer for a change made
      const { id, project: _, name: __, signal, ...query } = a
      if (!signal && Object.values(query).some((v) => v !== undefined)) throw new ToolError('invalid_arguments', 'A new query needs signal.', 'Give signal (logs or spans) with the whole new query.')
      return api.request('PATCH', `/api/saved-queries/${enc(id)}`, { query: { project: projectOf(a) }, body: savedPatch(a.filters ?? [], a) })
    },
  }),
  tool({
    name: 'saved_delete',
    title: 'Delete a saved query',
    description: `Deletes a saved query for good. ${ON_REQUEST}`,
    input: { id: text('from saved_list'), ...projectArg },
    writes: true,
    destructive: true,
    idempotent: true,
    run: (api, a) => api.request('DELETE', `/api/saved-queries/${enc(a.id)}`, { query: { project: projectOf(a) } }),
  }),
  tool({
    name: 'ask',
    title: 'Ask for a query',
    description:
      'houston’s own model turns a question into a query. Prefer writing the query yourself with logs, spans, count or agg; use this when unsure of the fields. command is the query as a CLI command, whose filters and flags are those tools’ arguments.',
    input: {
      question: text('in plain words'),
      ...projectArg,
      signal: text('logs or spans (default: the model picks)').optional(),
      ...windowArgs('the model picks'),
      run: flag('run the query too; its answer is in result').optional(),
      limit: number('rows when run').optional(),
    },
    writes: false,
    run: async (api, a) => {
      const query = { project: projectOf(a) }
      const asked = await api.request<{ query: QueryInput }>('POST', '/api/query/ask', { query, body: askBody(a.question, a, 'UTC') })
      const q = withLimit(asked.query, a)
      const answer = { ...asked, command: cliCommand(asked.query) }
      return a.run ? { ...answer, result: await api.request<RowsResponse>('POST', '/api/query', { query, body: q }) } : answer
    },
  }),
]
