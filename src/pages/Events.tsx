import { useCallback, useMemo, useState } from 'react'
import { assignSeries } from '../../shared/colors'
import { ATTRS } from '../../shared/columns'
import { breakdownFields, eventsHref, eventState, identityFields, uniqueQuery } from '../../shared/events'
import { formatBytes, formatCount, formatMs, formatPercent, formatTime, toMs } from '../../shared/format'
import { parseField, type QueryInput } from '../../shared/query/ast'
import { withRange } from '../../shared/query/range'
import type { EventsResponse, HistogramResponse, RowsResponse } from '../../shared/query/responses'
import { addFilter, aggQuery, EXPLORER_PATH, histogramQuery, rowsQuery, stateToSearch, tailHref, valueFilter, type ExplorerState } from '../../shared/query/url'
import { ERROR_WHEN } from '../../shared/signals'
import { HistogramPanel } from '../components/HistogramPanel'
import { PageBar, PageTitle, useRefreshControl, useTimeControl } from '../components/PageChrome'
import { ResultsTable, shownColumns, type Row } from '../components/Results'
import { RowDetail } from '../components/RowDetail'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, withProject } from '../lib/api'
import { useGlobalRange, useResolvedRange } from '../lib/explorer'
import { useProjectParam } from '../lib/project'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'

const ROWS = 100
const VALUES = 50
const COUNT = { fn: 'count' as const }

type Range = { from: number; to: number }
const explorerLink = (st: ExplorerState) => EXPLORER_PATH + '?' + stateToSearch(st)

/** Every event name in the range, or (`?name=`) one event: how often, by which values, for how many users, and its rows. */
export function Events() {
  const project = useProjectParam()
  const search = new URLSearchParams(useSearch())
  const range = useGlobalRange()
  const name = search.get('name')
  const by = search.get('by')
  const [nonce, setNonce] = useState(0)
  const window = useResolvedRange(range, `${project}|${name}|${nonce}`)
  const setRange = (r: typeof range) => navigate(`/events?${withRange(location.search, r)}`)
  useTimeControl(range, setRange)
  useRefreshControl(() => setNonce((n) => n + 1))
  const field = by && parseField('logs', by) ? by : 'service'
  // keyed, so nothing picked in one event carries over to the next
  return name ? (
    <EventPage key={`${project}|${name}`} name={name} project={project} st={eventState(name, range, project)} window={window} nonce={nonce} by={field} onBy={(f) => navigate(eventsHref({ project, name, by: f, range }), true)} onZoom={setRange} />
  ) : (
    <Catalogue project={project} range={range} window={window} nonce={nonce} onZoom={setRange} />
  )
}

function Catalogue({ project, range, window, nonce, onZoom }: { project: string | null; range: ExplorerState['range']; window: Range; nonce: number; onZoom(r: Range): void }) {
  const list = useAsync(project ? JSON.stringify([project, window, nonce]) : null, (signal) => api<EventsResponse>(withProject(`/events?from=${window.from}&to=${window.to}`, project!), { signal }))
  const histBody: QueryInput = { signal: 'logs', timeRange: window, filters: [{ field: 'event_name', op: 'exists', value: true }], agg: COUNT, groupBy: ['event_name'] }
  const hist = useAsync(project ? JSON.stringify([project, histBody, nonce]) : null, (signal) => api<HistogramResponse>(withProject('/query/histogram', project!), { body: histBody, signal }))
  const events = list.data?.events ?? []
  const open = (name: string) => eventsHref({ project, name, range })
  return (
    <div className="flex h-full flex-col">
      <PageTitle>Events</PageTitle>
      {(events.length > 0 || list.loading) && (
        <div className="flex-none border-b border-base-300 bg-base-100 px-3 pbs-1 pbe-2">
          <HistogramPanel hist={hist} from={window.from} to={window.to} field="event_name" agg={COUNT} height={120} onZoom={onZoom} onPick={(s) => !s.none && !s.other && navigate(open(s.key))} />
        </div>
      )}
      <div className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-base-300 bg-base-200 px-3 py-1 text-[12px]">
        {list.loading && <span className="loading loading-spinner loading-xs" aria-label="Loading" />}
        {list.data && (
          <span>
            <span className="text-base-content font-mono">{events.length}</span> event name{events.length === 1 ? '' : 's'} · <span className="font-mono">{formatMs(list.data.meta.ms)}</span> · <span className="font-mono">{formatBytes(list.data.meta.bytesScanned)}</span> scanned
          </span>
        )}
        <span className="ms-auto">An event is a log record with an event name.</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-base-100">
        {list.error ? (
          <ErrorState error={list.error} onRetry={list.reload} />
        ) : !list.data ? (
          list.loading ? <Loading /> : <Empty>Pick a project.</Empty>
        ) : !events.length ? (
          <NoEvents />
        ) : (
          <table className="table-dense" aria-label="Events">
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col" className="text-end">Count</th>
                <th scope="col" className="text-end">Errors</th>
                <th scope="col" className="text-end">Services</th>
                <th scope="col" className="text-end">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.name}>
                  <td className="max-w-96 truncate">
                    <a className="link link-hover font-mono" href={open(e.name)} onClick={onLinkClick}>
                      {e.name}
                    </a>
                  </td>
                  <td className="text-end font-mono">{formatCount(e.count)}</td>
                  <td className={`text-end font-mono ${e.errors ? 'tone-error' : 'text-muted'}`}>
                    {e.errors ? (
                      <a className="link link-hover" href={explorerLink({ ...eventState(e.name, range, project), filters: [...eventState(e.name, range).filters, ERROR_WHEN.logs!] })} onClick={onLinkClick}>
                        {formatCount(e.errors)}
                      </a>
                    ) : (
                      '0'
                    )}
                  </td>
                  <td className="text-end font-mono">{formatCount(e.services)}</td>
                  <td className="text-muted text-end font-mono whitespace-nowrap">{formatTime(toMs(e.lastSeen), { date: true, millis: false })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

function NoEvents() {
  return (
    <Empty>
      <p>No events in this range. Send one with the client, any OpenTelemetry SDK (a log record with an event name) or the CLI:</p>
      <pre className="panel mt-3 inline-block overflow-x-auto px-3 py-2 text-start font-mono text-[12px]">
        {`houston.event('order.placed', { 'user.id': id, 'order.total': 42.5 })

houston send events order.placed --service shop --attr order.total=42.5
houston deploy --service shop --env production`}
      </pre>
    </Empty>
  )
}

function EventPage({ name, project, st, window, nonce, by, onBy, onZoom }: { name: string; project: string | null; st: ExplorerState; window: Range; nonce: number; by: string; onBy(f: string): void; onZoom(r: Range): void }) {
  const [selected, setSelected] = useState<Row | null>(null)
  const useQuery = <T,>(path: string, body: QueryInput | null) => useAsync(project && body ? JSON.stringify([project, body, nonce]) : null, (signal) => api<T>(withProject(path, project!), { body: body!, signal }))
  // the breakdown, and the chart split the same way
  const split: ExplorerState = { ...st, range: window, agg: COUNT, groupBy: [by] }
  const rows = useQuery<RowsResponse>('/query', rowsQuery({ ...st, range: window }, { limit: ROWS }))
  const total = useQuery<RowsResponse>('/query', aggQuery({ ...split, groupBy: [] }, 1))
  const values = useQuery<RowsResponse>('/query', aggQuery(split, VALUES))
  const hist = useQuery<HistogramResponse>('/query/histogram', histogramQuery(split))

  const list = rows.data?.rows ?? []
  const fields = useMemo(() => breakdownFields(list), [list])
  const who = useMemo(() => identityFields(list), [list])
  const uniques = [...new Set([...who, by])]
  const color = useMemo(() => assignSeries(list.map((r) => String(r.service ?? ''))), [list])
  const colorOf = useCallback((s: unknown) => color.get(String(s ?? '')), [color])
  const n = Number(total.data?.rows[0]?.value ?? 0)
  const columns = ['ts', 'severity', 'service', ...(list.some((r) => r.body) ? ['body'] : []), ATTRS]
  // a filter on one event is a search: it opens in the Explorer
  const onFilter = (field: string, value: unknown, exclude: boolean) => navigate(explorerLink({ ...st, filters: addFilter(st.filters, valueFilter(field, value, exclude)) }))
  const query = '?' + stateToSearch(st)
  return (
    <div className="flex h-full flex-col">
      <PageTitle>
        <span className="flex items-center gap-2">
          <a href={eventsHref({ project, range: st.range })} onClick={onLinkClick} className="link link-hover text-muted font-normal">
            Events
          </a>
          <span className="text-muted" aria-hidden>
            /
          </span>
          <span className="max-w-[60ch] truncate font-mono text-[13px]">{name}</span>
        </span>
      </PageTitle>
      <PageBar>
        <label className="text-muted flex items-center gap-2 text-[12px]">
          Break down by
          <select className="select select-sm w-auto max-w-72 font-mono" value={by} onChange={(e) => onBy(e.target.value)}>
            {(fields.includes(by) ? fields : [by, ...fields]).map((f) => (
              <option key={f} value={f}>
                {f.replace(/^attr\./, '')}
              </option>
            ))}
          </select>
        </label>
        <a className="btn btn-sm" href={EXPLORER_PATH + query} onClick={onLinkClick}>
          Open in Explorer
        </a>
        <a className="btn btn-sm" href={tailHref(st)} onClick={onLinkClick} title="This event, live">
          Tail
        </a>
        <a className="btn btn-sm" href={'/monitors/new' + query} onClick={onLinkClick} title="Alert on this event">
          Create monitor
        </a>
      </PageBar>
      <div className="flex-none border-b border-base-300 bg-base-100 px-3 pbs-1 pbe-2">
        <HistogramPanel hist={hist} from={window.from} to={window.to} field={by} agg={COUNT} height={120} onZoom={onZoom} onPick={(s, exclude) => !s.other && onFilter(by, s.none ? null : s.key, exclude)} />
      </div>
      <dl className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-5 gap-y-0.5 border-b border-base-300 bg-base-200 px-3 py-1 text-[12px]">
        <div className="flex gap-1">
          <dt>Events</dt>
          <dd className="text-base-content font-mono">{total.data ? formatCount(n) : '…'}</dd>
        </div>
        {list.length > 0 && uniques.map((f) => <Unique key={f} field={f} body={uniqueQuery(st, f, window)} project={project} nonce={nonce} />)}
      </dl>
      <div className="split min-h-0 flex-1">
        <div className="event-split min-h-0 bg-base-100">
          <section className="min-h-0 overflow-auto" aria-label={`By ${by}`}>
            {values.error ? (
              <ErrorState error={values.error} onRetry={values.reload} />
            ) : !values.data ? (
              <Loading />
            ) : (
              <table className="table-dense" aria-label={`Events by ${by}`}>
                <thead>
                  <tr>
                    <th scope="col" className="font-mono">{by.replace(/^attr\./, '')}</th>
                    <th scope="col" className="text-end">Count</th>
                    <th scope="col" className="text-end">Share</th>
                  </tr>
                </thead>
                <tbody>
                  {values.data.rows.map((r, i) => (
                    <tr key={i}>
                      <td className="max-w-0 w-full truncate font-mono text-[12px]">
                        <button type="button" className={`link link-hover max-w-full truncate text-start ${r[by] == null ? 'text-muted' : ''}`} title="Open these in the Explorer" onClick={() => onFilter(by, r[by], false)}>
                          {r[by] == null ? '(none)' : String(r[by])}
                        </button>
                      </td>
                      <td className="text-end font-mono">{formatCount(Number(r.value))}</td>
                      <td className="text-muted text-end font-mono">{n ? formatPercent(Number(r.value) / n) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
          <section className="min-h-0 overflow-auto" aria-label="Latest">
            {rows.error ? (
              <ErrorState error={rows.error} onRetry={rows.reload} />
            ) : !rows.data ? (
              <Loading label="Querying…" />
            ) : !list.length ? (
              <Empty>
                No <span className="font-mono">{name}</span> in this range. Widen it, or see it arrive live in{' '}
                <a className="link" href={tailHref(st)} onClick={onLinkClick}>
                  Tail
                </a>
                .
              </Empty>
            ) : (
              <ResultsTable rows={list} columns={shownColumns('logs', columns, list, { color: colorOf })} selected={selected} onSelect={(r) => setSelected(r === selected ? null : r)} label={`Latest ${name}`} />
            )}
          </section>
        </div>
        {selected && <RowDetail row={selected} signal="logs" project={project} onFilter={onFilter} onClose={() => setSelected(null)} />}
      </div>
    </div>
  )
}

/** How many different values of one field: `user.id` 1,204. */
function Unique({ field, body, project, nonce }: { field: string; body: QueryInput; project: string | null; nonce: number }) {
  const r = useAsync(project ? JSON.stringify([project, body, nonce]) : null, (signal) => api<RowsResponse>(withProject('/query', project!), { body, signal }))
  return (
    <div className="flex gap-1">
      <dt>
        Unique <span className="font-mono">{field.replace(/^attr\./, '')}</span>
      </dt>
      <dd className="text-base-content font-mono" title="Approximate">
        {r.data ? formatCount(Number(r.data.rows[0]?.value ?? 0)) : r.error ? '–' : '…'}
      </dd>
    </div>
  )
}
