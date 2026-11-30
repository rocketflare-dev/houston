import { useCallback, useMemo, useRef, useState } from 'react'
import { assignSeries } from '../../shared/colors'
import type { QueryInput } from '../../shared/query/ast'
import { facetWindow } from '../../shared/query/fields'
import { addFilter, histogramQuery, rootsWindow, rowsQuery, stateToSearch, traceHref, valueFilter } from '../../shared/query/url'
import { FilterBar } from '../components/FilterBar'
import { HistogramPanel, type HistogramResult } from '../components/HistogramPanel'
import { ResultsTable, spanColumns, type Row } from '../components/Results'
import { PageBar, PageTitle, useRefreshControl, useTimeControl } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, withProject } from '../lib/api'
import { useExplorerState, useResolvedRange, useSlashFocus } from '../lib/explorer'
import { navigate } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { ROWS_LIMIT, StatusLine } from './Explorer'

type RowsResult = { rows: Row[]; meta: { ms: number; bytesScanned: number; from: number; to: number } }

/** Span search: root spans by default (one row per trace), click through to the waterfall. */
export function Traces() {
  const { st, set, project } = useExplorerState('spans')
  const [nonce, setNonce] = useState(0)
  // the project param isn't part of the run: adding it to the URL mustn't re-run the query
  const range = useResolvedRange(st.range, stateToSearch({ ...st, project: undefined, columns: undefined }) + '|' + nonce)
  const searchRef = useRef<HTMLInputElement>(null)
  useSlashFocus(searchRef)

  const rowsBody: QueryInput = { ...rowsQuery(st, { limit: ROWS_LIMIT, roots: true }), timeRange: range }
  const histBody: QueryInput = { ...histogramQuery({ ...st, agg: undefined }, { roots: true }), timeRange: range }
  const rows = useAsync(project ? JSON.stringify([project, rowsBody, nonce]) : null, (signal) => api<RowsResult>(withProject('/query', project!), { body: rowsBody, signal }))
  const hist = useAsync(project ? JSON.stringify([project, histBody, nonce]) : null, (signal) => api<HistogramResult>(withProject('/query/histogram', project!), { body: histBody, signal }))

  const list = rows.data?.rows ?? []
  const services = useMemo(() => assignSeries(list.map((r) => String(r.service ?? ''))), [list])
  const color = useCallback((s: unknown) => services.get(String(s ?? '')), [services])
  const maxNs = Math.max(0, ...list.map((r) => Number(r.duration_ns) || 0))
  // which of the listed traces hold an ERROR span anywhere (a root can be OK while a child failed): just after the list
  // over the minutes the listed roots cover, not the page's range (every span listed: a child's trace began earlier)
  const ids = [...new Set(list.map((r) => String(r.trace_id ?? '')).filter((id) => /^[0-9a-f]{32}$/.test(id)))].slice(0, 200)
  const errWindow = st.allSpans ? range : rootsWindow(list.filter((r) => ids.includes(String(r.trace_id))))
  const errBody = { traceIds: ids, ...errWindow }
  const errs = useAsync(project && ids.length && errWindow ? JSON.stringify([project, errBody, nonce]) : null, (signal) => api<{ traceIds: string[] }>(withProject('/traces/errors', project!), { body: errBody, signal }))
  const errorTraces = useMemo(() => new Set(errs.data?.traceIds ?? []), [errs.data])

  useTimeControl(st.range, (r) => set({ range: r }))
  useRefreshControl(() => setNonce((n) => n + 1))

  return (
    <div className="flex h-full flex-col">
      <PageTitle>Traces</PageTitle>
      <PageBar below={
            <FilterBar
              ref={searchRef}
              project={project}
              signal="spans"
              facetWindow={facetWindow(range.to - range.from)}
              rows={list}
              filters={st.filters}
              onFilters={(filters) => set({ filters })}
              search={st.search}
              onSearch={(s) => set({ search: s })}
              searchLabel="Search span names"
            />
      }>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" className="checkbox checkbox-xs" checked={!st.allSpans} onChange={(e) => set({ allSpans: !e.target.checked || undefined })} />
          Root spans only
        </label>
      </PageBar>
      <div className="flex-none border-b border-base-300 bg-base-100 px-3 pbs-1 pbe-2">
        <HistogramPanel hist={hist} from={range.from} to={range.to} field="status" height={72} onZoom={(r) => set({ range: r })} onPick={(s, exclude) => set({ filters: addFilter(st.filters, valueFilter('status', s.key, exclude)) })} />
      </div>
      <StatusLine rows={rows.data} loading={rows.loading} limit={ROWS_LIMIT} unit={st.allSpans ? 'spans' : 'traces'} />
      <div className="min-h-0 flex-1 overflow-auto bg-base-100">
        {rows.error ? (
          <ErrorState error={rows.error} onRetry={rows.reload} />
        ) : !rows.data ? (
          rows.loading ? <Loading label="Querying…" /> : <Empty>Pick a project to search.</Empty>
        ) : !list.length ? (
          <Empty>No {st.allSpans ? 'spans' : 'root spans'} match in this time range.</Empty>
        ) : (
          <ResultsTable rows={list} columns={spanColumns(color, maxNs, errorTraces)} selected={null} onSelect={(r) => navigate(traceHref(String(r.trace_id), r, project, { span: st.allSpans }))} label="Traces" follow={false} />
        )}
      </div>
    </div>
  )
}
