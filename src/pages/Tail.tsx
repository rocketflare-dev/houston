import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { assignSeries } from '../../shared/colors'
import { formatCount } from '../../shared/format'
import { parseField, type QueryInput } from '../../shared/query/ast'
import { addFilter, explorerHref, parseState, tailSearch, valueFilter, type ExplorerSignal, type ExplorerState } from '../../shared/query/url'
import { PAGE_ROWS } from '../../shared/tail'
import { AskBar } from '../components/AskBar'
import { FilterBar } from '../components/FilterBar'
import { ColumnEditor, ResultsTable, shownColumns, type Row } from '../components/Results'
import { RowDetail } from '../components/RowDetail'
import { PageBar, PageTitle } from '../components/PageChrome'
import { Empty } from '../components/States'
import { useTableColumns } from '../lib/columns'
import { useSlashFocus } from '../lib/explorer'
import { useProjectParam } from '../lib/project'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useTail, type TailView } from '../lib/tail'

/** The tail ignores the range; the AST wants one. */
const TAIL_RANGE = { last: '5m' } as const

export function Tail() {
  const search = useSearch()
  const project = useProjectParam()
  const st = useMemo(() => parseState(search, 'logs'), [search])
  const set = useCallback(
    (patch: Partial<ExplorerState>, replace = false) => {
      const next = { ...parseState(location.search, 'logs'), ...patch, project: project ?? undefined }
      const qs = tailSearch(next)
      navigate('/tail' + (qs ? '?' + qs : ''), replace)
    },
    [project],
  )
  const query = useMemo<QueryInput>(() => ({ signal: st.signal, timeRange: TAIL_RANGE, filters: st.filters, ...(st.search && { search: st.search }) }), [st.signal, st.filters, st.search])

  const [paused, setPaused] = useState(false)
  const [atTop, setAtTop] = useState(true)
  const { view, client } = useTail(project, query, paused || !atTop)
  const scroller = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  useSlashFocus(searchRef)

  const [picked, setPicked] = useState<{ row: Row; key: string } | null>(null)
  const selKey = JSON.stringify([project, query])
  const selected = picked && picked.key === selKey ? picked.row : null
  const rows = useMemo(() => view.rows.map((x) => x.row), [view.rows])
  const keys = useMemo(() => new Map(view.rows.map((x) => [x.row, x.k])), [view.rows])
  const services = useMemo(() => assignSeries(rows.map((r) => String(r.service ?? ''))), [rows])
  const color = useCallback((s: unknown) => services.get(String(s ?? '')), [services])
  const maxNs = st.signal === 'spans' ? Math.max(0, ...rows.map((r) => Number(r.duration_ns) || 0)) : 0
  const columns = useTableColumns(st.signal, st.columns, (c) => set({ columns: c }, true))
  const tableCols = useMemo(() => shownColumns(st.signal, columns.cols, rows, { color, maxNs }), [st.signal, columns.cols, rows, color, maxNs])

  // a new query starts at the top, live
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
    setAtTop(true)
  }, [selKey])

  const jumpToLive = () => {
    scroller.current?.scrollTo({ top: 0 })
    setAtTop(true)
    setPaused(false)
    client?.release()
  }
  const switchSignal = (signal: ExplorerSignal) => {
    if (signal === st.signal) return
    setPicked(null)
    set({ signal, filters: st.filters.filter((f) => !!parseField(signal, f.field)), columns: undefined })
  }
  const onFilter = (field: string, value: unknown, exclude: boolean) => set({ filters: addFilter(st.filters, valueFilter(field, value, exclude)) })

  return (
    <div className="flex h-full flex-col">
      <PageTitle>Tail</PageTitle>
      <PageBar
        below={
          <>
          <AskBar project={project} st={st} page="tail" rows={rows} onApply={(next) => (setPicked(null), set({ signal: next.signal, filters: next.filters, search: next.search }))} />
          <FilterBar
            ref={searchRef}
            project={project}
            signal={st.signal}
            facetWindow="1h"
            rows={rows}
            filters={st.filters}
            onFilters={(filters) => set({ filters })}
            search={st.search}
            onSearch={(s) => set({ search: s })}
            searchLabel={st.signal === 'logs' ? 'Search messages' : 'Search span names'}
          />
          </>
        }
      >
        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
        <div className="join" role="group" aria-label="Signal">
          {(['logs', 'spans'] as const).map((s) => (
            <button key={s} type="button" className="btn btn-sm join-item" aria-pressed={st.signal === s} onClick={() => switchSignal(s)}>
              {s === 'logs' ? 'Logs' : 'Spans'}
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-sm" aria-pressed={paused} onClick={() => (paused ? jumpToLive() : setPaused(true))} title={paused ? 'Resume the stream' : 'Hold new rows'}>
          {paused ? 'Resume' : 'Pause'}
        </button>
        <a className="btn btn-sm" href={explorerHref({ project: project ?? undefined, signal: st.signal, filters: st.filters, search: st.search, columns: st.columns })} onClick={onLinkClick}>
          Open in Explorer
        </a>
        </div>
      </PageBar>
      <TailStatusLine view={view} paused={paused} unit={st.signal === 'logs' ? 'logs' : 'spans'} onRetry={() => client?.retryNow()} />
      <div className="split min-h-0 flex-1">
        <div className="relative min-h-0">
          <div ref={scroller} className="h-full overflow-auto bg-base-100" onScroll={(e) => setAtTop(e.currentTarget.scrollTop < 8)}>
            {view.error ? (
              <div className="m-3 rounded-panel border border-error p-3" role="alert">
                <p className="text-error">That filter isn’t valid for the tail.</p>
                <p className="text-muted font-mono text-[12px] break-words">{view.error}</p>
              </div>
            ) : !project ? (
              <Empty>Pick a project to tail.</Empty>
            ) : !rows.length ? (
              <Empty>
                {view.status === 'live'
                  ? `Waiting for ${st.signal === 'logs' ? 'logs' : 'spans'}. Rows that match show up here as they are ingested; the last few minutes are replayed when the filter changes.`
                  : view.status === 'signed_out'
                    ? 'Signed out.'
                    : 'Connecting…'}
              </Empty>
            ) : (
              <ResultsTable
                rows={rows}
                rowKey={(r) => keys.get(r) ?? 0}
                columns={tableCols}
                sizing={columns.sizing}
                tools={<ColumnEditor signal={st.signal} cols={columns.cols} rows={rows} onChange={columns.edit} onReset={columns.reset} />}
                selected={selected}
                onSelect={(r) => setPicked(r === selected ? null : { row: r, key: selKey })}
                label={st.signal === 'logs' ? 'Live logs' : 'Live spans'}
              />
            )}
          </div>
          {(view.held > 0 || !atTop) && rows.length > 0 && (
            <button type="button" className="btn btn-primary btn-xs absolute inset-bs-9 start-1/2 z-10 -translate-x-1/2 shadow-none" onClick={jumpToLive}>
              {view.held > 0 ? `${formatCount(view.held)} new · ` : ''}Jump to live
            </button>
          )}
        </div>
        {selected && <RowDetail row={selected} signal={st.signal} project={project} onFilter={onFilter} onClose={() => setPicked(null)} />}
      </div>
    </div>
  )
}

const STATUS: Record<TailView['status'], { label: string; tone: string }> = {
  connecting: { label: 'Connecting…', tone: 'tone-muted' },
  live: { label: 'Live', tone: 'tone-success' },
  reconnecting: { label: 'Reconnecting', tone: 'tone-warning' },
  signed_out: { label: 'Signed out', tone: 'tone-error' },
}

function TailStatusLine({ view, paused, unit, onRetry }: { view: TailView; paused: boolean; unit: string; onRetry(): void }) {
  // re-render twice a second while a reconnect is pending, for the countdown
  const [, tick] = useState(0)
  useEffect(() => {
    if (!view.retryAt) return
    const t = setInterval(() => tick((n) => n + 1), 500)
    return () => clearInterval(t)
  }, [view.retryAt])
  const now = Date.now()
  const s = paused && view.status === 'live' ? { label: 'Paused', tone: 'tone-warning' } : STATUS[view.status]
  const retryIn = view.retryAt ? Math.max(0, Math.ceil((view.retryAt - now) / 1000)) : null
  return (
    <div className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-3 gap-y-0.5 py-1 border-b border-base-300 bg-base-200 px-3 text-[12px]" aria-live="polite">
      <span className={`flex items-center gap-1.5 font-medium ${s.tone}`}>
        <span aria-hidden className={`tail-dot ${view.status === 'live' && !paused ? 'tail-dot-live' : ''}`} />
        {s.label}
        {view.status === 'reconnecting' && retryIn !== null && <span className="text-muted font-normal"> in {retryIn} s</span>}
      </span>
      {view.status === 'reconnecting' && (
        <button type="button" className="btn btn-ghost btn-xs" onClick={onRetry}>
          Retry now
        </button>
      )}
      <span>
        <span className="text-base-content font-mono">{view.rate < 10 ? view.rate.toFixed(1) : formatCount(Math.round(view.rate))}</span>/s
      </span>
      <span>
        <span className="text-base-content font-mono">{formatCount(view.rows.length)}</span> {unit}
        {view.rows.length >= PAGE_ROWS && ` (the newest ${formatCount(PAGE_ROWS)})`}
      </span>
      {view.replayed !== null && view.replayed > 0 && <span>{formatCount(view.replayed)} from the last 5 min</span>}
      {view.lagging && <span className="tone-warning">Catching up…</span>}
      {view.dropped > 0 && (
        <span className="tone-warning" title="Rows that arrived faster than this page could take, or while it held more than it keeps">
          <span className="font-mono">{formatCount(view.dropped)}</span> dropped
        </span>
      )}
      <span className="ms-auto">Live rows as they are ingested, before they reach search.</span>
    </div>
  )
}
