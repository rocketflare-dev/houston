import { useMemo, useRef } from 'react'
import { formatAgo, formatTime } from '../../shared/format'
import { parsePriceView, priceText, providerLabel, syncOverdue, viewPrices, withPriceView, type ModelPricesResponse, type PriceSort, type PriceSync, type PriceView } from '../../shared/model-prices'
import type { SortState } from '../../shared/table-view'
import { PageBar, PageTitle, useRefreshControl } from '../components/PageChrome'
import { Empty, ErrorState, Loading } from '../components/States'
import { SortHead } from '../components/Usage'
import { api } from '../lib/api'
import { navigate, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useSlashFocus } from '../lib/explorer'

const COLUMNS: { by: PriceSort; label: string }[] = [
  { by: 'input', label: 'Input' },
  { by: 'cacheRead', label: 'Cache read' },
  { by: 'cacheWrite', label: 'Cache write' },
  { by: 'output', label: 'Output' },
]

/** `/settings/prices`: the list prices that model calls are costed with, and when they were last synced. */
export function ModelPrices() {
  const search = useSearch()
  const find = useRef<HTMLInputElement>(null)
  useSlashFocus(find)
  const view = useMemo(() => parsePriceView(search), [search])
  const set = (v: Partial<PriceView>) => {
    const q = withPriceView(search, { ...view, ...v })
    navigate(location.pathname + (q ? `?${q}` : ''), true)
  }
  const sortBy = (s: SortState<PriceSort>) => set(s)
  const { data, error, loading, reload } = useAsync('prices', (signal) => api<ModelPricesResponse>('/llm/prices', { signal }))
  useRefreshControl(reload)
  const shown = useMemo(() => viewPrices(data?.prices ?? [], view), [data, view])
  const providers = useMemo(() => [...new Set(data?.prices.map((p) => p.provider))].sort((a, b) => providerLabel(a).localeCompare(providerLabel(b))), [data])

  return (
    <>
      <PageTitle>Model prices</PageTitle>
      <PageBar>
        <input ref={find} type="search" className="input input-sm w-72" placeholder="Search models or providers  ( / )" aria-label="Search models or providers" maxLength={100} value={view.q} onChange={(e) => set({ q: e.target.value })} />
        <select className="select select-sm w-52" aria-label="Provider" value={view.provider} onChange={(e) => set({ provider: e.target.value })}>
          <option value="">All providers</option>
          {/* one from a link that the list doesn't have still shows as what is filtered by */}
          {(view.provider && data && !providers.includes(view.provider) ? [view.provider, ...providers] : providers).map((p) => (
            <option key={p} value={p}>
              {providerLabel(p)}
            </option>
          ))}
        </select>
        {data && (
          <span className="text-muted text-[12px]" role="status">
            {shown.length === data.prices.length ? `${shown.length} models` : `${shown.length} of ${data.prices.length} models`}
          </span>
        )}
      </PageBar>
      <div className="flex flex-col gap-3 p-4">
        {error ? (
          <ErrorState error={error} onRetry={reload} />
        ) : !data ? (
          loading && <Loading />
        ) : (
          <>
            <Sync sync={data.sync} />
            {shown.length ? (
              <div className="panel overflow-x-auto">
                <table className="table-dense" aria-label="Model prices, US dollars per million tokens">
                  <thead>
                    <tr>
                      <SortHead by="model" view={view} onSort={sortBy} text>
                        Model
                      </SortHead>
                      <SortHead by="provider" view={view} onSort={sortBy} text>
                        Provider
                      </SortHead>
                      {COLUMNS.map((c) => (
                        <SortHead key={c.by} by={c.by} view={view} onSort={sortBy}>
                          {c.label}
                        </SortHead>
                      ))}
                      <th scope="col">From</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((p) => (
                      <tr key={`${p.provider} ${p.model}`}>
                        <td className="font-mono">{p.model}</td>
                        <td className="whitespace-nowrap">{providerLabel(p.provider)}</td>
                        {COLUMNS.map((c) => (
                          <td key={c.by} className="text-end font-mono">
                            {priceText(p[c.by as 'input'])}
                          </td>
                        ))}
                        <td className="text-muted whitespace-nowrap">{p.from === 'fetched' ? 'Synced' : 'Built in'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>No model matches. Calls to a model without a price show as unpriced.</Empty>
            )}
          </>
        )}
      </div>
    </>
  )
}

const at = (ms: number) => formatTime(ms, { date: true, millis: false }).slice(0, 16)

function Sync({ sync: s }: { sync: PriceSync }) {
  const now = Date.now()
  return (
    <div className="flex max-w-[100ch] flex-col gap-1">
      <p>
        {!s.host ? (
          `Syncing is off. Only the built-in prices of ${s.builtIn} are in use.`
        ) : s.checkedAt === null ? (
          `Not synced yet. The built-in prices of ${s.builtIn} are in use until the first sync from ${s.host}.`
        ) : (
          <>
            Last synced <strong title={at(s.checkedAt)}>{formatAgo(s.checkedAt, now)}</strong> ({at(s.checkedAt)}) from {s.host}.
            {s.nextAt !== null && ` Next sync ${s.nextAt > now ? at(s.nextAt) : 'is due now'}.`}
          </>
        )}
      </p>
      {syncOverdue(s, now) && (
        <p className="tone-warning" role="status">
          Syncs are daily, and none has worked for over a day. These are the last prices that came through.
        </p>
      )}
      <p className="text-muted text-[12px]">
        List prices in US dollars per million tokens, synced once a day and after each deploy. – means no known price.{s.host && s.checkedAt !== null && ` Built-in prices, of ${s.builtIn}, fill in for models the synced list doesn’t have.`}
      </p>
    </div>
  )
}
