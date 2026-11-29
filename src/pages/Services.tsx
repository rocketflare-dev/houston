import { useEffect, useState } from 'react'
import { assignSeries } from '../../shared/colors'
import { formatBytes, formatCount, formatDuration, formatMs, formatPercent } from '../../shared/format'
import { defaultState, EXPLORER_PATH, stateToSearch, type ExplorerState } from '../../shared/query/url'
import type { Filter } from '../../shared/query/ast'
import { parseServicesWindow, servicesWindow } from '../../shared/query/range'
import { Service } from '../components/Results'
import { PageTitle, useRefreshControl, useTimeControl } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, withProject } from '../lib/api'
import { useProjectParam } from '../lib/explorer'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useTimeRange } from '../store/range'

type Svc = { service: string; spans: number; spanErrors: number; p50Ns: number | null; p95Ns: number | null; logs: number; logErrors: number }
type Result = { window: string; services: Svc[]; meta: { ms: number; bytesScanned: number } }


/** Every service seen in the window: request rate, errors and latency from spans; log volume and errors. */
export function Services() {
  const project = useProjectParam()
  // ?window= wins and is remembered as the global range; without one, the global range's window (an absolute range
  // has none: the default, and a note). Not written back to the URL, so a visit never replaces an absolute range.
  const fromUrl = parseServicesWindow(new URLSearchParams(useSearch()).get('window'))
  const { range, setRange } = useTimeRange()
  const fromGlobal = servicesWindow(range)
  const win = fromUrl ?? fromGlobal ?? '1h'
  useEffect(() => {
    if (fromUrl) setRange({ last: fromUrl })
  }, [fromUrl, setRange])
  const setWin = (w: string) => {
    const p = new URLSearchParams(location.search)
    p.set('window', w)
    navigate(`/services?${p}`)
  }
  const [nonce, setNonce] = useState(0)
  // the top bar's picker: a relative range is the window (?window=); an absolute one is remembered, and Services
  // keeps its default with a note
  useTimeControl(fromUrl ? { last: fromUrl } : range, (r) => {
    if ('last' in r && parseServicesWindow(r.last)) return setWin(r.last)
    setRange(r)
    const p = new URLSearchParams(location.search)
    p.delete('window')
    navigate(`/services?${p}`)
  })
  useRefreshControl(() => setNonce((n) => n + 1))
  const r = useAsync(project ? `${project}|${win}|${nonce}` : null, (signal) => api<Result>(withProject(`/services?window=${win}`, project!), { signal }))
  const list = r.data?.services ?? []
  const colors = assignSeries(list.map((s) => s.service))
  const link = (path: string, signal: 'logs' | 'spans', service: string, extra: Filter[] = []) => {
    const st: ExplorerState = { ...defaultState(signal), project: project ?? undefined, range: { last: win }, filters: [{ field: 'service', op: 'eq', value: service }, ...extra], ...(path === '/traces' && { allSpans: true }) }
    return `${path}?${stateToSearch(st, signal === 'spans' && path === '/traces' ? 'spans' : 'logs')}`
  }
  return (
    <div className="flex h-full flex-col">
      <PageTitle>Services</PageTitle>
      <div className="text-muted flex min-h-7 flex-none flex-wrap items-center gap-x-3 gap-y-0.5 py-1 border-b border-base-300 bg-base-200 px-3 text-[12px]">
        {r.loading && <span className="loading loading-spinner loading-xs" aria-label="Loading" />}
        {r.data && (
          <span>
            <span className="text-base-content font-mono">{list.length}</span> services · <span className="font-mono">{formatMs(r.data.meta.ms)}</span> · <span className="font-mono">{formatBytes(r.data.meta.bytesScanned)}</span> scanned
          </span>
        )}
        {!fromUrl && !fromGlobal && <span>The chosen time range is absolute; Services shows the last {win}.</span>}
        <span className="ms-auto">Requests, errors and latency come from spans (every span, not only roots).</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-base-100">
        {r.error ? (
          <ErrorState error={r.error} onRetry={r.reload} />
        ) : !r.data ? (
          r.loading ? <Loading /> : <Empty>Pick a project.</Empty>
        ) : !list.length ? (
          <Empty>No spans or logs in the last {win}.</Empty>
        ) : (
          <table className="table-dense" aria-label="Services">
            <thead>
              <tr>
                <th scope="col">Service</th>
                <th scope="col" className="text-end">Spans</th>
                <th scope="col" className="text-end">Error rate</th>
                <th scope="col" className="text-end">p50</th>
                <th scope="col" className="text-end">p95</th>
                <th scope="col" className="text-end">Logs</th>
                <th scope="col" className="text-end">Error logs</th>
                <th scope="col">
                  <span className="sr-only">Links</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => {
                const rate = s.spans ? s.spanErrors / s.spans : null
                return (
                  <tr key={s.service}>
                    <td className="max-w-72">
                      <Service name={s.service} step={colors.get(s.service)} />
                    </td>
                    <td className="text-end font-mono">{formatCount(s.spans)}</td>
                    <td className={`text-end font-mono ${rate ? 'tone-error' : 'text-muted'}`}>
                      {rate === null ? '–' : rate ? <a className="link link-hover" href={link('/traces', 'spans', s.service, [{ field: 'status', op: 'eq', value: 'ERROR' }])} onClick={onLinkClick}>{formatPercent(rate)}</a> : '0%'}
                    </td>
                    <td className="text-end font-mono">{formatDuration(s.p50Ns)}</td>
                    <td className="text-end font-mono">{formatDuration(s.p95Ns)}</td>
                    <td className="text-end font-mono">{formatCount(s.logs)}</td>
                    <td className={`text-end font-mono ${s.logErrors ? 'tone-error' : 'text-muted'}`}>
                      {s.logErrors ? <a className="link link-hover" href={link(EXPLORER_PATH, 'logs', s.service, [{ field: 'severity_number', op: 'gte', value: 17 }])} onClick={onLinkClick}>{formatCount(s.logErrors)}</a> : '0'}
                    </td>
                    <td className="whitespace-nowrap text-end">
                      {s.logs > 0 && (
                        <a className="btn btn-ghost btn-xs" href={link(EXPLORER_PATH, 'logs', s.service)} onClick={onLinkClick} aria-label={`Logs for ${s.service}`}>
                          Logs
                        </a>
                      )}
                      {s.spans > 0 && (
                        <a className="btn btn-ghost btn-xs" href={link('/traces', 'spans', s.service)} onClick={onLinkClick} aria-label={`Traces for ${s.service}`}>
                          Traces
                        </a>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
