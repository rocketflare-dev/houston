import { useCallback, useMemo, useRef, useState } from 'react'
import { assignSeries } from '../../shared/colors'
import { SEARCH_LAG_TEXT } from '../../shared/freshness'
import { cleanColumns, isDefaultColumns } from '../../shared/columns'
import { formatBytes, formatCount, formatMs } from '../../shared/format'
import { parseField, type AggFn, type QueryInput } from '../../shared/query/ast'
import { facetWindow } from '../../shared/query/fields'
import { addFilter, aggQuery, EXPLORER_PATH, histogramQuery, rowsQuery, stateFromQuery, stateToSearch, tailHref, valueFilter, type ExplorerSignal, type ExplorerState } from '../../shared/query/url'
import { AggControls, aggLabel } from '../components/AggControls'
import { AskBar } from '../components/AskBar'
import { FilterBar } from '../components/FilterBar'
import { aggFormat, HistogramPanel, type HistogramResult } from '../components/HistogramPanel'
import { ColumnEditor, ResultsTable, shownColumns, type Row } from '../components/Results'
import { RowDetail } from '../components/RowDetail'
import { SavedQueries } from '../components/SavedQueries'
import { PageHeader } from '../components/Shell'
import { Empty, ErrorState, Loading } from '../components/States'
import { TimeRangePicker } from '../components/TimeRangePicker'
import { api, withProject } from '../lib/api'
import { useTableColumns } from '../lib/columns'
import { useExplorerState, useResolvedRange, useSlashFocus } from '../lib/explorer'
import { navigate, onLinkClick } from '../lib/router'
import { useAsync } from '../lib/useAsync'

export const ROWS_LIMIT = 200
const AGG_LIMIT = 100

type Meta = { ms: number; bytesScanned: number; from: number; to: number }
type RowsResult = { rows: Row[]; meta: Meta }

/** Rows seen last per signal: they feed the field picker's attribute keys (aggregate mode has no rows of its own). */
const seen: Record<ExplorerSignal, Row[]> = { logs: [], spans: [] }

/** Drops filters and groups the other signal doesn't have (switching logs ↔ spans). */
function forSignal(st: ExplorerState, signal: ExplorerSignal): Partial<ExplorerState> {
  const ok = (f: string) => !!parseField(signal, f)
  const agg = st.agg && (!st.agg.field || ok(st.agg.field)) ? st.agg : st.agg ? { fn: 'count' as AggFn } : undefined
  return { signal, filters: st.filters.filter((f) => ok(f.field)), groupBy: st.groupBy.filter(ok), agg, columns: undefined }
}

export function Explorer() {
  const { st, set, project } = useExplorerState('logs')
  const [nonce, setNonce] = useState(0)
  // the project param and the columns aren't part of the run: changing them in the URL mustn't re-run the query
  const range = useResolvedRange(st.range, stateToSearch({ ...st, project: undefined, columns: undefined }) + '|' + nonce)
  const columns = useTableColumns(st.signal, st.columns, (c) => set({ columns: c }, true))
  const searchRef = useRef<HTMLInputElement>(null)
  useSlashFocus(searchRef)
  const [picked, setPicked] = useState<{ row: Row; project: string | null } | null>(null)
  const setSelected = (row: Row | null) => setPicked(row && { row, project })
  // a row from another project (switched since) isn't selected
  const selected = picked && picked.project === project ? picked.row : null

  const aggMode = !!st.agg
  const rowsBody: QueryInput = { ...(aggMode ? aggQuery(st, AGG_LIMIT) : rowsQuery(st, { limit: ROWS_LIMIT })), timeRange: range }
  const histBody: QueryInput = { ...histogramQuery(st), timeRange: range }
  const rowsKey = project ? JSON.stringify([project, rowsBody, nonce]) : null
  const histKey = project ? JSON.stringify([project, histBody, nonce]) : null
  // in parallel: the histogram doesn't wait for the rows
  const rows = useAsync(rowsKey, (signal) => api<RowsResult>(withProject('/query', project!), { body: rowsBody, signal }))
  const hist = useAsync(histKey, (signal) => api<HistogramResult>(withProject('/query/histogram', project!), { body: histBody, signal }))
  if (!aggMode && rows.data) seen[st.signal] = rows.data.rows

  const list = rows.data?.rows ?? []
  const services = useMemo(() => assignSeries(list.map((r) => String(r.service ?? ''))), [list])
  const color = useCallback((s: unknown) => services.get(String(s ?? '')), [services])
  const maxNs = st.signal === 'spans' && !aggMode ? Math.max(0, ...list.map((r) => Number(r.duration_ns) || 0)) : 0

  const onFilter = (field: string, value: unknown, exclude: boolean) => set({ filters: addFilter(st.filters, valueFilter(field, value, exclude)) })
  const savedQuery: QueryInput = aggMode ? aggQuery(st, AGG_LIMIT) : rowsQuery(st, { limit: ROWS_LIMIT })
  const fw = facetWindow(range.to - range.from)
  const sel = aggMode ? null : selected

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Explorer">
        <div className="join" role="group" aria-label="Signal">
          {(['logs', 'spans'] as const).map((s) => (
            <button key={s} type="button" className={`btn btn-sm join-item`} aria-pressed={st.signal === s} onClick={() => st.signal !== s && (setSelected(null), set(forSignal(st, s)))}>
              {s === 'logs' ? 'Logs' : 'Spans'}
            </button>
          ))}
        </div>
        <div className="join" role="group" aria-label="Mode">
          <button type="button" className={`btn btn-sm join-item`} aria-pressed={!aggMode} onClick={() => aggMode && set({ agg: undefined, groupBy: [] })}>
            Events
          </button>
          <button type="button" className={`btn btn-sm join-item`} aria-pressed={aggMode} onClick={() => !aggMode && (setSelected(null), set({ agg: { fn: 'count' }, groupBy: ['service'] }))}>
            Aggregate
          </button>
        </div>
        <TimeRangePicker value={st.range} onChange={(r) => set({ range: r })} />
        <button type="button" className="btn btn-sm" onClick={() => setNonce((n) => n + 1)} aria-label="Run the query again" title="Run again">
          Refresh
        </button>
        <a className="btn btn-sm" href={tailHref({ ...st, project: project ?? undefined })} onClick={onLinkClick} title="These filters, live">
          Tail this query
        </a>
        <a className="btn btn-sm" href={'/monitors/new?' + stateToSearch({ ...st, project: project ?? undefined })} onClick={onLinkClick} title="Alert on this query">
          Create monitor
        </a>
        <SavedQueries
          project={project}
          current={savedQuery}
          columns={isDefaultColumns(st.signal, columns.cols) ? undefined : columns.cols}
          onOpen={(q, cols) => {
            setSelected(null)
            const next = stateFromQuery(q, project ?? undefined)
            navigate(EXPLORER_PATH + '?' + stateToSearch({ ...next, columns: cleanColumns(next.signal, cols) ?? undefined }))
          }}
        />
      </PageHeader>
      <AskBar project={project} st={st} rows={seen[st.signal]} onApply={(next) => (setSelected(null), set(next))} />
      <FilterBar
        ref={searchRef}
        project={project}
        signal={st.signal}
        facetWindow={fw}
        rows={seen[st.signal]}
        filters={st.filters}
        onFilters={(filters) => set({ filters })}
        search={st.search}
        onSearch={(s) => set({ search: s })}
        searchLabel={st.signal === 'logs' ? 'Search messages' : 'Search span names'}
      />
      {st.agg && <AggControls signal={st.signal} agg={st.agg} groupBy={st.groupBy} rows={seen[st.signal]} onChange={(agg, groupBy) => set({ agg, groupBy })} />}
      <div className="flex-none border-b border-base-300 bg-base-100 px-3 pbs-1 pbe-2">
        <HistogramPanel
          hist={hist}
          from={range.from}
          to={range.to}
          field={aggMode ? st.groupBy[0] : st.signal === 'logs' ? 'severity' : 'status'}
          agg={st.agg}
          height={aggMode ? 160 : 84}
          onZoom={(r) => set({ range: r })}
          onPick={(s, exclude) => {
            const f = aggMode ? st.groupBy[0] : st.signal === 'logs' ? 'severity' : 'status'
            if (f) onFilter(f, s.none ? null : s.key, exclude)
          }}
        />
      </div>
      <StatusLine rows={rows.data} loading={rows.loading} limit={aggMode ? AGG_LIMIT : ROWS_LIMIT} unit={aggMode ? 'groups' : st.signal === 'logs' ? 'logs' : 'spans'} />
      <div className="split min-h-0 flex-1">
        <div className="min-h-0 overflow-auto bg-base-100">
          {rows.error ? (
            <ErrorState error={rows.error} onRetry={rows.reload} />
          ) : !rows.data ? (
            rows.loading ? <Loading label="Querying…" /> : <Empty>Pick a project to search.</Empty>
          ) : !list.length ? (
            <Empty>
              Nothing matches in this time range. Widen the range or remove a filter; the newest rows can take {SEARCH_LAG_TEXT} to show up (see{' '}
              <a href="/tail" onClick={onLinkClick} className="link">
                Tail
              </a>
              ).
            </Empty>
          ) : aggMode ? (
            <AggTable st={st} rows={list} onDrill={(r) => set({ agg: undefined, groupBy: [], filters: st.groupBy.reduce((fs, g) => addFilter(fs, valueFilter(g, r[g], false)), st.filters) })} />
          ) : (
            <ResultsTable
              rows={list}
              columns={shownColumns(st.signal, columns.cols, list, { color, maxNs })}
              tools={<ColumnEditor signal={st.signal} cols={columns.cols} rows={list} onChange={columns.edit} />}
              selected={sel}
              onSelect={(r) => setSelected(r === sel ? null : r)}
              label={st.signal === 'logs' ? 'Logs' : 'Spans'}
            />
          )}
        </div>
        {sel && !aggMode && <RowDetail row={sel} signal={st.signal} project={project} onFilter={onFilter} onClose={() => setSelected(null)} />}
      </div>
    </div>
  )
}

/** Row count, timing and cost of the rows query, and the lag note. */
export function StatusLine({ rows, loading, limit, unit }: { rows?: RowsResult; loading: boolean; limit: number; unit: string }) {
  const n = rows?.rows.length ?? 0
  return (
    <div className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-3 gap-y-0.5 py-1 border-b border-base-300 bg-base-200 px-3 text-[12px]">
      {loading && <span className="loading loading-spinner loading-xs" aria-label="Loading" />}
      {rows && (
        <span>
          <span className="text-base-content font-mono">{formatCount(n)}</span> {unit}
          {n >= limit && (unit === 'groups' ? ` (the top ${limit})` : ` (the newest ${limit}; narrow the search for more)`)} · <span className="font-mono">{formatMs(rows.meta.ms)}</span> ·{' '}
          <span className="font-mono">{formatBytes(rows.meta.bytesScanned)}</span> scanned
        </span>
      )}
      <span className="ms-auto">
        Results lag ingest by {SEARCH_LAG_TEXT}; for what's happening now, use{' '}
        <a href="/tail" onClick={onLinkClick} className="link">
          Tail
        </a>
        .
      </span>
    </div>
  )
}

function AggTable({ st, rows, onDrill }: { st: ExplorerState; rows: Row[]; onDrill(r: Row): void }) {
  const format = aggFormat(st.agg)
  const cols = st.groupBy
  return (
    <table className="table-dense" aria-label="Aggregate">
      <thead>
        <tr>
          {cols.map((g) => (
            <th key={g} scope="col" className="font-mono">
              {g}
            </th>
          ))}
          <th scope="col" className="w-40 text-end font-mono">
            {aggLabel(st.agg!)}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr
            key={i}
            className={cols.length ? 'row-select' : ''}
            tabIndex={cols.length ? 0 : undefined}
            title={cols.length ? 'Show these events' : undefined}
            onClick={() => cols.length && onDrill(r)}
            onKeyDown={(e) => cols.length && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onDrill(r))}
          >
            {cols.map((g) => (
              <td key={g} className={`max-w-96 truncate font-mono text-[12px] ${r[g] == null ? 'text-muted' : ''}`}>
                {r[g] == null ? '(none)' : String(r[g])}
              </td>
            ))}
            <td className="text-end font-mono">{r.value == null ? '–' : format(Number(r.value))}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
