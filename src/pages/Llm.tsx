import { useCallback, useMemo, useRef, useState } from 'react'
import { seriesVar } from '../../shared/colors'
import { formatCount, formatDuration, formatPercent, formatTime, formatUsd, toMs } from '../../shared/format'
import { cacheShare, costText, inputTokens, LLM_BY, LLM_BY_ALL, type LlmBy, type LlmPrices, type LlmProject, type LlmRow, type LlmStats, type LlmTotals } from '../../shared/llm-usage'
import { callFilters, callsOf, FEW_CALLS, groupsOf, llmHistogram, matchesGroup, modelSeries, narrowLlm, openGroup, parseLlmView, partsOf, pricesOf, projectOf, sortGroups, withLlmView, type LlmChart, type LlmGroup, type LlmView, type LlmViewSort, type PriceUsed } from '../../shared/llm-view'
import { ALL_PROJECTS } from '../../shared/project-scope'
import { durationMs, type Filter, type QueryInput, type TimeRange } from '../../shared/query/ast'
import { withRange } from '../../shared/query/range'
import type { LlmUsageResponse, RowsResponse } from '../../shared/query/responses'
import { defaultState, EXPLORER_PATH, stateToSearch, traceHref } from '../../shared/query/url'
import type { TraceRef } from '../../shared/db-insights'
import { capRange } from '../../shared/table-view'
import { Drawer, KeyValues, Section } from '../components/Detail'
import { HistogramPanel } from '../components/HistogramPanel'
import { PageBar, PageTitle, useRefreshControl, useTimeControl } from '../components/PageChrome'
import { onRowKey } from '../components/Results'
import { SpanTypeIcon } from '../components/SpanType'
import { Empty, ErrorState, Loading, Notice } from '../components/States'
import { Choice, ProjectLink, RangeCut, SortHead, Stat, StatStrip } from '../components/Usage'
import { api, withProject } from '../lib/api'
import { useGlobalRange, useResolvedRange, useSlashFocus } from '../lib/explorer'
import { useProjectScope } from '../lib/project'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'

const BY: Record<LlmBy, { one: string; many: string }> = { model: { one: 'Model', many: 'Models' }, path: { one: 'Path', many: 'Paths' }, service: { one: 'Service', many: 'Services' }, project: { one: 'Project', many: 'Projects' } }
const CHART: Record<LlmChart, { label: string; title?: string; what: string; format(n: number): string }> = {
  cost: { label: 'Cost', what: 'Cost over time by model', format: formatUsd },
  tokens: { label: 'Tokens', title: 'Input (cached or not) and output', what: 'Tokens over time by model', format: formatCount },
  time: { label: 'Time in calls', title: 'Every call’s duration added up: calls that ran at the same time count each', what: 'Total time spent in calls over time by model', format: (n) => formatDuration(n) },
  calls: { label: 'Calls', what: 'Calls over time by model', format: formatCount },
}
const CALLS_LOADED = 50
const CALLS_SHOWN = 10
const PARTS_SHOWN = 20

const hrefOf = (patch: Partial<LlmView>) => `/llm?${withLlmView(location.search, patch)}`
const narrowHref = (slug: string) => `/llm?${narrowLlm(location.search, slug)}`
const refHref = (t: TraceRef, project: string | null) => traceHref(t.traceId, { ts: t.ts, span_id: t.spanId }, project, { span: true })
const plural = (n: number, one: string, many = `${one}s`) => `${formatCount(n)} ${n === 1 ? one : many}`

/** What a cost leaves out for want of a price; null when it leaves nothing out. */
const unpricedText = (s: LlmStats) => (s.unpriced.calls ? `${plural(s.unpriced.calls, 'call')} unpriced` : s.unpriced.tokens ? `${plural(s.unpriced.tokens, 'token')} unpriced` : null)
/** Why a percentile of so few calls says little; null for enough of them. */
const fewText = (s: LlmStats) => (s.calls >= FEW_CALLS ? null : s.calls === 1 ? 'There was one call: this is its duration' : `Of ${s.calls} calls only`)

/** Model calls, of one project or of every one together: what they cost, in money, tokens and time, by model, path or service (or project). */
export function Llm() {
  const project = useProjectScope()
  // keyed: one project's numbers never show under another's name
  return <LlmPage key={project} project={project} />
}

function LlmPage({ project }: { project: string | null }) {
  const every = project === ALL_PROJECTS
  const search = useSearch()
  const view = useMemo(() => parseLlmView(search), [search])
  const chosen = useGlobalRange()
  const { range, cut } = capRange(chosen)
  const [nonce, setNonce] = useState(0)
  const window = useResolvedRange(range, `${nonce}`)
  const setRange = (r: TimeRange) => navigate(`/llm?${withRange(location.search, r)}`)
  useTimeControl(chosen, setRange)
  useRefreshControl(() => setNonce((n) => n + 1))
  const r = useAsync(project ? JSON.stringify([window, nonce]) : null, (signal) => api<LlmUsageResponse>(withProject(`/llm/usage?from=${window.from}&to=${window.to}`, project!), { signal }))
  const data = r.data
  const set = (patch: Partial<LlmView>, replace = false) => navigate(hrefOf(patch), replace)
  const close = useCallback(() => navigate(hrefOf({ open: null }), true), [])
  const find = useRef<HTMLInputElement>(null)
  useSlashFocus(find)

  const series = useMemo(() => modelSeries(data?.models ?? []), [data])
  const hist = useMemo(() => ({ data: data && llmHistogram(data, view.chart, series), error: null, loading: r.loading, reload: r.reload }), [data, view.chart, series, r.loading, r.reload])
  const groups = useMemo(() => (data ? groupsOf(data, view.by, project) : []), [data, view.by, project])
  const open = openGroup(view, project)
  const shown = useMemo(() => sortGroups(groups.filter((g) => matchesGroup(g, view.q)), view), [groups, view])
  const t = data?.totals
  const chart = CHART[view.chart]
  const note = [view.chart === 'cost' && t?.unpriced.tokens ? `Not drawn: ${unpricedText(t)}.` : '', hist.data?.buckets.some((b) => b.other) ? `“other” is ${plural(series.others, 'more model')}.` : ''].filter(Boolean).join(' ')

  return (
    <div className="flex h-full flex-col">
      <PageTitle>AI</PageTitle>
      <PageBar>
        <input ref={find} type="search" className="input input-sm w-56" placeholder={`Filter ${BY[view.by].many.toLowerCase()} ( / )`} aria-label={`Filter ${BY[view.by].many.toLowerCase()}`} maxLength={100} value={view.q} onChange={(e) => set({ q: e.target.value }, true)} />
        <Choice label="By" value={view.by} options={(every ? LLM_BY_ALL : LLM_BY).map((value) => ({ value, label: BY[value].one }))} onChange={(by) => set({ by }, true)} />
        <div className="ms-auto">
          <Choice label="Chart" value={view.chart} options={(['cost', 'tokens', 'time', 'calls'] as const).map((value) => ({ value, ...CHART[value] }))} onChange={(chart) => set({ chart }, true)} />
        </div>
      </PageBar>
      <Totals t={t} loading={r.loading} data={data} />
      {cut && <RangeCut />}
      {!!t?.unreadable && <Notice>{plural(t.unreadable, 'more span looks', 'more spans look')} like model calls, but their attributes are too large to read. They are in none of the numbers.</Notice>}
      {t?.cut && (
        <Notice>
          There are too many groups to list or price them all, so costs may be too low.{every && t.cutProjects.length > 0 && ` Some are missing from ${t.cutProjects.map((slug) => data!.projects.find((p) => p.project.slug === slug)?.project.name ?? slug).join(', ')}.`} A shorter time range has the rest.
        </Notice>
      )}
      {!!t?.calls && (
        <div className="flex-none border-b border-base-300 bg-base-100 px-3 pbs-1 pbe-2">
          {hist.data && !hist.data.buckets.length ? (
            <p className="text-muted py-3">None of these calls has a known cost, so there is none to draw. Tokens, time and calls have a chart.</p>
          ) : (
            <HistogramPanel hist={hist} from={window.from} to={window.to} field="model" agg={{ fn: 'sum' }} colors={series.colors} format={chart.format} note={note} height={110} onZoom={setRange} label={chart.what} />
          )}
        </div>
      )}
      <div className="split min-h-0 flex-1">
        <div className="usage-pane min-h-0 bg-base-100">
          {r.error ? (
            <ErrorState error={r.error} onRetry={r.reload} />
          ) : !data ? (
            r.loading ? <Loading /> : <Empty>Pick a project.</Empty>
          ) : !data.totals.calls ? (
            <NoCalls every={every} range={range} onRange={setRange} />
          ) : (
            <>
              {shown.length ? (
                <UsageTable list={shown} total={data.totals.cost} view={view} open={open?.key ?? null} every={every} colorOf={(g) => stepVar(series.colors.get(series.names.get(g.id) ?? ''))} onOpen={(g) => set(g.key === open?.key ? { open: null } : { open: g.id, in: every && view.by !== 'model' ? g.projects[0].project.slug : null }, open !== null)} />
              ) : (
                <Empty>No {BY[view.by].one.toLowerCase()} matches “{view.q}”.</Empty>
              )}
              <PriceNotes t={data.totals} prices={data.prices} />
            </>
          )}
        </div>
        {open && <GroupDrawer key={`${view.by} ${open.key}`} by={view.by} id={open.id} data={data} group={groups.find((g) => g.key === open.key) ?? null} loading={r.loading} project={open.slug} every={every} range={range} onClose={close} />}
      </div>
    </div>
  )
}

const stepVar = (step: number | undefined) => (step === undefined ? 'var(--text-muted)' : seriesVar(step))

function Totals({ t, loading, data }: { t: LlmTotals | undefined; loading: boolean; data: LlmUsageResponse | undefined }) {
  const none = loading ? '…' : '–'
  const share = t && cacheShare(t.tokens)
  return (
    <StatStrip loading={loading} meta={data?.meta}>
      <Stat label="Cost" title="List prices, in US dollars. ≥: some of it has no price" note={t && t.cost !== null ? unpricedText(t) : null}>
        {t ? costText(t) : none}
      </Stat>
      <Stat label="Calls">{t ? formatCount(t.calls) : none}</Stat>
      <Stat label={t?.calls === 1 ? 'Duration' : 'p95'} note={t && t.calls > 1 && t.calls < FEW_CALLS ? `of ${t.calls} calls` : null}>
        {t ? (t.calls ? formatDuration(t.p95Ns) : '–') : none}
      </Stat>
      <Stat label="Tokens" title="Every input token, cached ones included, and the output">
        {t ? `${formatCount(inputTokens(t.tokens))} in / ${formatCount(t.tokens.output)} out` : none}
      </Stat>
      <Stat label="Input from cache">{t ? formatPercent(share) : none}</Stat>
      <Stat label="Errors" bad={!!t?.errors}>
        {t ? (t.errors ? `${formatCount(t.errors)} (${formatPercent(t.errors / t.calls)})` : '0') : none}
      </Stat>
      {!!t?.truncated && (
        <Stat label="Truncated" title="Replies cut at the token limit">
          {formatCount(t.truncated)}
        </Stat>
      )}
    </StatStrip>
  )
}

function NoCalls({ every, range, onRange }: { every: boolean; range: TimeRange; onRange(r: TimeRange): void }) {
  const week = ('last' in range ? durationMs(range.last) : range.to - range.from) >= durationMs('7d')
  return (
    <Empty>
      <p className="flex flex-wrap items-center gap-2">
        No model calls{every && ' in any project'} in this time range.
        {!week && (
          <button type="button" className="btn btn-xs" onClick={() => onRange({ last: '7d' })}>
            Look at the last 7 days
          </button>
        )}
      </p>
      <p className="mt-3">To see calls here, wrap the model client with houston’s, or use any OpenTelemetry instrumentation of it:</p>
      <pre className="panel mt-2 inline-block max-w-full overflow-x-auto px-3 py-2 text-start font-mono text-[12px]">
        {`span kind CLIENT, with the attributes
  gen_ai.operation.name          chat
  gen_ai.provider.name           anthropic
  gen_ai.request.model           claude-sonnet-5-6
  gen_ai.usage.input_tokens      1200
  gen_ai.usage.output_tokens     300`}
      </pre>
      <p className="mt-3">See docs/sending-data.md. New spans show here after a minute or two.</p>
    </Empty>
  )
}

const COLUMNS: { by: LlmViewSort; label: string; title?: string }[] = [
  { by: 'calls', label: 'Calls' },
  { by: 'input', label: 'Tokens in', title: 'Every input token, cached ones included' },
  { by: 'cached', label: 'Cached', title: 'Input tokens read from the provider’s cache' },
  { by: 'output', label: 'Tokens out' },
  { by: 'p50', label: 'p50' },
  { by: 'p95', label: 'p95' },
  { by: 'max', label: 'Max' },
  { by: 'errors', label: 'Errors' },
  { by: 'truncated', label: 'Truncated', title: 'Replies cut at the token limit' },
]

function UsageTable({ list, total, view, open, every, colorOf, onOpen }: { list: LlmGroup[]; total: number | null; view: LlmView; open: string | null; every: boolean; colorOf(g: LlmGroup): string; onOpen(g: LlmGroup): void }) {
  const owned = every && view.by !== 'project'
  const head = ({ by, label, title }: (typeof COLUMNS)[number]) => (
    <SortHead key={by} by={by} view={view} text={by === 'name'} title={title} onSort={(next) => navigate(hrefOf(next), true)}>
      {label}
    </SortHead>
  )
  const num = (n: number) => <td className={`text-end font-mono whitespace-nowrap ${n ? '' : 'text-muted'}`}>{formatCount(n)}</td>
  return (
    <table className="table-dense" aria-label={BY[view.by].many}>
      <thead>
        <tr>
          {head({ by: 'name', label: BY[view.by].one })}
          {owned && <th scope="col">Project</th>}
          {head({ by: 'cost', label: 'Cost' })}
          <th scope="col" title="Of the cost that is known">
            Share
          </th>
          {COLUMNS.map(head)}
        </tr>
      </thead>
      <tbody>
        {list.map((g) => {
          const share = g.cost !== null && total ? g.cost / total : null
          const few = fewText(g)
          return (
            <tr key={g.key} className="row-select" tabIndex={0} aria-selected={g.key === open} onClick={() => onOpen(g)} onKeyDown={(e) => onRowKey(e, () => onOpen(g), open !== null)}>
              <td className="w-full max-w-0 min-w-52">
                <span className="flex min-w-0 items-baseline gap-2">
                  {view.by === 'model' && <span className="swatch" style={{ background: colorOf(g) }} aria-hidden />}
                  {view.by === 'project' ? <ProjectLink project={g.projects[0].project} href={narrowHref(g.id)} /> : <Name name={g.name} />}
                  {g.provider && <span className="text-muted min-w-0 shrink-[4] truncate text-[11px]" title={g.provider}>{g.provider}</span>}
                </span>
              </td>
              {owned && <td className="max-w-40 truncate"><Projects g={g} /></td>}
              <td className={`text-end font-mono whitespace-nowrap ${g.cost === null ? 'text-muted' : ''}`} title={unpricedText(g) ?? (g.cost === null ? 'No tokens were reported' : undefined)}>
                {costText(g)}
              </td>
              <td className="whitespace-nowrap">
                {share === null ? (
                  <span className="text-muted">–</span>
                ) : (
                  <span className="flex items-center gap-2">
                    <span className="duration-track" aria-hidden>
                      <span style={{ inlineSize: `${share * 100}%`, background: 'var(--span-ai)' }} />
                    </span>
                    <span className="text-muted font-mono">{sharePercent(share)}</span>
                  </span>
                )}
              </td>
              {num(g.calls)}
              {num(inputTokens(g.tokens))}
              <td className={`text-end font-mono whitespace-nowrap ${g.tokens.cacheRead ? '' : 'text-muted'}`}>{g.tokens.cacheRead ? `${formatCount(g.tokens.cacheRead)} (${formatPercent(cacheShare(g.tokens))})` : '0'}</td>
              {num(g.tokens.output)}
              <td className={`text-end font-mono whitespace-nowrap ${few ? 'text-muted' : ''}`} title={few ?? undefined}>{formatDuration(g.p50Ns)}</td>
              <td className={`text-end font-mono whitespace-nowrap ${few ? 'text-muted' : ''}`} title={few ?? undefined}>{formatDuration(g.p95Ns)}</td>
              <td className="text-end font-mono whitespace-nowrap">{formatDuration(g.maxNs)}</td>
              <td className={`text-end font-mono whitespace-nowrap ${g.errors ? 'tone-error' : 'text-muted'}`}>{g.errors ? `${formatCount(g.errors)} (${formatPercent(g.errors / g.calls)})` : '0'}</td>
              {num(g.truncated)}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

/** Whose calls these are. A model can be several projects', which its drawer lists. */
function Projects({ g }: { g: LlmGroup }) {
  const one = projectOf(g)
  if (one) return <ProjectLink project={one} href={narrowHref(one.slug)} />
  return (
    <span className="text-muted" title={g.projects.map((p) => p.project.name).join(', ')}>
      {g.projects.length} projects
    </span>
  )
}

/** A cost that is there but tiny isn't 0%. */
const sharePercent = (share: number) => (share > 0 && share < 0.0001 ? '<0.01%' : formatPercent(share))

const Name = ({ name }: { name: string | null }) =>
  name === null ? (
    <span className="text-muted">(unknown)</span>
  ) : (
    <span className="truncate font-mono text-[12px]" title={name}>
      {name}
    </span>
  )

const dateOf = (ms: number) => formatTime(ms, { date: true, millis: false }).slice(0, 16)

function PriceNotes({ t, prices }: { t: LlmTotals; prices: LlmPrices }) {
  const left = [t.unpriced.tokens && `${plural(t.unpriced.tokens, 'token')} without a known price${t.unpriced.calls ? ` (${plural(t.unpriced.calls, 'call')} to models without one)` : ''}`, t.noUsage && `${plural(t.noUsage, 'call')} that reported no tokens`].filter(Boolean)
  const f = prices.fetched
  return (
    <div className="usage-pinned text-muted flex flex-col gap-1 p-3 text-[12px]">
      {left.length > 0 && <p>Not in the cost: {left.join('; ')}.</p>}
      <p className="max-w-[100ch]">
        {f
          ? `List prices from ${f.host}, fetched ${dateOf(f.at)}${f.checkedAt > f.at ? ` and unchanged on ${dateOf(f.checkedAt)}` : ''}; built-in ones of ${prices.builtIn} where it has none.`
          : `Only the built-in list prices of ${prices.builtIn} are in use.`}{' '}
        They apply to past calls too, without discounts.{' '}
        <a className="link" href="/settings/prices" onClick={onLinkClick}>
          All model prices
        </a>
        . Providers differ on whether input tokens include the cached ones: they are taken to when there are at least as many.
      </p>
    </div>
  )
}

/** `project`: whose group it is; null for a model over every project, which is one project's when only that one calls it. */
function GroupDrawer({ by, id, data, group: g, loading, project, every, range, onClose }: { by: LlmBy; id: string; data: LlmUsageResponse | undefined; group: LlmGroup | null; loading: boolean; project: string | null; every: boolean; range: TimeRange; onClose(): void }) {
  const what = BY[by].one
  const parts = useMemo(() => partsOf(data?.rows ?? [], by, id, project), [data, by, id, project])
  const owner = g && projectOf(g)
  // spans are looked up in one project
  const filters = useMemo(() => (g && owner ? callFilters(by, g, data!.models, parts) : null), [g, owner, by, data, parts])
  const state = { ...defaultState('spans'), project: owner?.slug, range }
  return (
    <Drawer
      label={`${what} details`}
      onClose={onClose}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <SpanTypeIcon category="ai" labelled={false} />
          {g ? <Name name={g.name} /> : what}
          {g?.provider && <span className="text-muted flex-none text-[11px]">{g.provider}</span>}
          {every && owner && by !== 'project' && <ProjectLink project={owner} href={narrowHref(owner.slug)} className="max-w-32 flex-none text-[12px] font-normal" />}
        </span>
      }
    >
      {!data && loading && <Loading />}
      {data && !g && <Empty>{data.totals.cut ? 'No numbers for this one: it has no calls in this time range, or isn’t among those listed.' : 'No calls of it in this time range. A longer one may have some.'}</Empty>}
      {g && owner && (filters || g.name) && (
        <div className="flex min-h-10 items-center gap-2 border-b border-base-300 px-3 py-2">
          {filters ? (
            <a className="btn btn-primary btn-xs" href={`${EXPLORER_PATH}?${stateToSearch({ ...state, filters })}`} onClick={onLinkClick}>
              Open in Explorer
            </a>
          ) : (
            <a className="btn btn-primary btn-xs" href={`/traces?${stateToSearch({ ...state, filters: [{ field: 'name', op: 'eq', value: g.name! }] }, 'spans')}`} onClick={onLinkClick}>
              Open in Traces
            </a>
          )}
          <span className="text-muted min-w-0 truncate text-[12px]">{filters ? 'The calls’ spans' : 'Every trace that starts there, with or without a call'}</span>
        </div>
      )}
      {g && <Numbers g={g} total={data!.totals.cost} />}
      {g && !owner && <ByProject g={g} />}
      {g && <Parts by={by} parts={parts} several={!owner} cut={data!.totals.cut} />}
      {g && <Tokens g={g} prices={pricesOf(data!.models, parts)} />}
      {g && owner && <Slowest by={by} g={g} parts={parts} project={owner.slug} />}
      {g && owner && filters && <LatestCalls by={by} filters={filters} window={data!.meta} project={owner.slug} />}
    </Drawer>
  )
}

function Numbers({ g, total }: { g: LlmGroup; total: number | null }) {
  const left = unpricedText(g)
  const few = fewText(g)
  const entries: [string, string | null][] = [
    ['cost', `${costText(g)}${g.cost !== null && total ? `, ${sharePercent(g.cost / total)} of known cost` : ''}${g.cost !== null && left ? ` (${left})` : ''}`],
    ['calls', `${formatCount(g.calls)} in ${plural(g.traces, 'trace')}`],
    ['time in calls', formatDuration(g.totalNs)],
    ...(g.calls === 1 ? [] : ([['p50', formatDuration(g.p50Ns)], ['p95', `${formatDuration(g.p95Ns)}${few ? ` (of ${g.calls} calls)` : ''}`], ['max', formatDuration(g.maxNs)]] as [string, string][])),
    ['errors', g.errors ? `${formatCount(g.errors)} (${formatPercent(g.errors / g.calls)})` : '0'],
    ['truncated', g.truncated ? `${formatCount(g.truncated)} cut at the token limit` : '0'],
    ['no tokens reported', g.noUsage ? plural(g.noUsage, 'call') : null],
  ]
  return (
    <Section title="Numbers">
      <KeyValues entries={entries.filter(([, v]) => v !== null)} />
    </Section>
  )
}

/** A model several projects call: what each one's calls come to, and its slowest. */
function ByProject({ g }: { g: LlmGroup }) {
  const p95 = (p: LlmProject) => <td className={`text-end font-mono whitespace-nowrap ${fewText(p) ? 'text-muted' : ''}`} title={fewText(p) ?? undefined}>{formatDuration(p.p95Ns)}</td>
  return (
    <Section title="Projects">
      <table className="table-dense" aria-label="By project">
        <thead>
          <tr>
            <th scope="col">Project</th>
            <th scope="col" className="text-end">Cost</th>
            <th scope="col" className="text-end">Calls</th>
            <th scope="col" className="text-end">p95</th>
            <th scope="col" className="text-end" title="Opens its trace">Slowest call</th>
          </tr>
        </thead>
        <tbody>
          {g.projects.map((p) => (
            <tr key={p.project.slug}>
              <td className="w-full max-w-0 min-w-32 truncate">
                <ProjectLink project={p.project} href={narrowHref(p.project.slug)} />
              </td>
              <td className={`text-end font-mono whitespace-nowrap ${p.cost === null ? 'text-muted' : ''}`} title={unpricedText(p) ?? undefined}>{costText(p)}</td>
              <td className="text-end font-mono">{formatCount(p.calls)}</td>
              {p95(p)}
              <td className="text-end font-mono whitespace-nowrap">
                {p.slowest ? (
                  <a className="link" href={refHref(p.slowest, p.project.slug)} onClick={onLinkClick} aria-label={`Slowest call in ${p.project.name}: ${formatDuration(p.maxNs)}`}>
                    {formatDuration(p.maxNs)}
                  </a>
                ) : (
                  formatDuration(p.maxNs)
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-muted px-3 pbs-1 text-[12px]">Pick one to see its latest calls.</p>
    </Section>
  )
}

/** The group split by everything else: what names a row, and the rest of what tells it apart. `several`: of more than one project. */
function Parts({ by, parts, several, cut }: { by: LlmBy; parts: LlmRow[]; several: boolean; cut: boolean }) {
  if (!parts.length) return null
  const rest = (p: LlmRow) => [several && p.project.name, by === 'service' ? null : p.service, by === 'model' ? null : p.provider, by === 'service' || by === 'project' ? p.path : null, p.operation, p.agent && `agent ${p.agent}`].filter(Boolean).join(' · ')
  return (
    <Section title={by === 'model' ? 'Called by' : 'Models'}>
      <table className="table-dense" aria-label={by === 'model' ? 'By path and service' : by === 'path' ? 'By model and service' : by === 'project' ? 'By model, path and service' : 'By model and path'}>
        <thead>
          <tr>
            <th scope="col">{by === 'model' ? 'Path' : 'Model'}</th>
            <th scope="col" className="text-end">Cost</th>
            <th scope="col" className="text-end">Calls</th>
            <th scope="col" className="text-end">p95</th>
          </tr>
        </thead>
        <tbody>
          {parts.slice(0, PARTS_SHOWN).map((p, i) => (
            <tr key={i}>
              <td className="w-full max-w-0 min-w-32">
                <span className="flex min-w-0 flex-col">
                  <Name name={by === 'model' ? p.path : p.model} />
                  <span className="text-muted truncate text-[11px]" title={rest(p)}>{rest(p)}</span>
                </span>
              </td>
              <td className={`text-end font-mono whitespace-nowrap ${p.cost === null ? 'text-muted' : ''}`} title={unpricedText(p) ?? undefined}>{costText(p)}</td>
              <td className="text-end font-mono">{formatCount(p.calls)}</td>
              <td className={`text-end font-mono whitespace-nowrap ${fewText(p) ? 'text-muted' : ''}`} title={fewText(p) ?? undefined}>{formatDuration(p.p95Ns)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {parts.length > PARTS_SHOWN && <p className="text-muted px-3 pbs-1 text-[12px]">And {formatCount(parts.length - PARTS_SHOWN)} more.</p>}
      {cut && <p className="text-muted px-3 pbs-1 text-[12px]">Some may be missing: there are too many to list.</p>}
    </Section>
  )
}

function Tokens({ g, prices }: { g: LlmGroup; prices: PriceUsed[] }) {
  const t = g.tokens
  const usd = (n: number | undefined) => <td className={`text-end font-mono ${n === undefined ? 'text-muted' : ''}`}>{n === undefined ? '–' : formatUsd(n)}</td>
  return (
    <Section title="Tokens and prices">
      <KeyValues
        entries={[
          ['input, not cached', formatCount(t.input)],
          ['input read from cache', formatCount(t.cacheRead)],
          ['input written to cache', formatCount(t.cacheWrite)],
          ['output', formatCount(t.output)],
        ]}
      />
      {prices.length > 0 && (
        <div className="mbs-2 overflow-x-auto" tabIndex={0} role="region" aria-label="Prices">
          <table className="table-dense" aria-label="US dollars per million tokens">
            <thead>
              <tr>
                <th scope="col">$ per 1M tokens</th>
                <th scope="col" className="text-end">Input</th>
                <th scope="col" className="text-end">Cache read</th>
                <th scope="col" className="text-end">Write</th>
                <th scope="col" className="text-end">Output</th>
              </tr>
            </thead>
            <tbody>
              {prices.map(({ provider, model, price }, i) => (
                <tr key={i}>
                  <td className="w-full max-w-0 min-w-40">
                    <span className="flex min-w-0 flex-col" title={provider ?? undefined}>
                      <Name name={model} />
                      <span className="text-muted text-[11px]">{price ? (price.from === 'fetched' ? 'fetched' : 'built in') : 'no known price'}</span>
                    </span>
                  </td>
                  {price ? (
                    <>
                      {usd(price.input)}
                      {usd(price.cacheRead)}
                      {usd(price.cacheWrite)}
                      {usd(price.output)}
                    </>
                  ) : (
                    <td colSpan={4} className="text-muted text-end">unpriced</td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}

/** The slowest call; for a path the slowest of each model, since its calls can't be searched for. */
function Slowest({ by, g, parts, project }: { by: LlmBy; g: LlmGroup; parts: LlmRow[]; project: string }) {
  const list = by === 'path' && parts.length > 1 ? parts.slice(0, CALLS_SHOWN).map((p) => ({ ns: p.maxNs, ref: p.slowest, model: p.model })) : [{ ns: g.maxNs, ref: g.slowest, model: null }]
  const refs = list.filter((x): x is typeof x & { ref: TraceRef } => x.ref !== null)
  if (!refs.length) return null
  return (
    <Section title={refs.length > 1 ? 'Slowest call of each model' : g.calls === 1 ? 'The call' : 'Slowest call'}>
      <ul className="flex flex-col gap-0.5 px-3 text-[12px]">
        {refs.map(({ ns, ref, model }, i) => (
          <li key={i} className="flex min-w-0 items-baseline gap-2">
            <a className="link flex-none font-mono" href={refHref(ref, project)} onClick={onLinkClick}>
              {formatDuration(ns)}
            </a>
            <span className="text-muted flex-none font-mono">{dateOf(toMs(ref.ts))}</span>
            {model && <span className="text-muted truncate font-mono" title={model}>{model}</span>}
          </li>
        ))}
      </ul>
    </Section>
  )
}

function LatestCalls({ by, filters, window, project }: { by: LlmBy; filters: Filter[]; window: { from: number; to: number }; project: string }) {
  const body: QueryInput = { signal: 'spans', timeRange: { from: window.from, to: window.to }, filters, limit: CALLS_LOADED }
  const r = useAsync(JSON.stringify([project, body]), (signal) => api<RowsResponse>(withProject('/query', project), { body, signal }))
  const calls = useMemo(() => callsOf(r.data?.rows ?? []).slice(0, CALLS_SHOWN), [r.data])
  return (
    <Section title="Latest calls">
      {r.error ? (
        <ErrorState error={r.error} onRetry={r.reload} />
      ) : !r.data ? (
        <Loading label="Looking for its calls…" />
      ) : !calls.length ? (
        <p className="text-muted px-3 py-1">None found.</p>
      ) : (
        <table className="table-dense" aria-label="Latest calls">
          <thead>
            <tr>
              <th scope="col">Time</th>
              {by !== 'model' && <th scope="col">Model</th>}
              <th scope="col" className="text-end">Duration</th>
              <th scope="col" className="text-end">In</th>
              <th scope="col" className="text-end">Out</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {calls.map(({ row, model, failed, tokens }) => (
              <tr key={String(row.span_id)}>
                <td className="whitespace-nowrap">
                  <a className="link font-mono" href={traceHref(String(row.trace_id), row, project, { span: true })} onClick={onLinkClick}>
                    {formatTime(toMs(row.ts), { date: true, millis: false }).slice(5)}
                  </a>
                </td>
                {by !== 'model' && (
                  <td className="w-full max-w-0 min-w-24">
                    <span className="flex min-w-0"><Name name={model} /></span>
                  </td>
                )}
                <td className="text-end font-mono whitespace-nowrap">{formatDuration(Number(row.duration_ns))}</td>
                <td className="text-end font-mono" title={tokens?.cacheRead ? `${formatCount(tokens.cacheRead)} from cache` : undefined}>{tokens ? formatCount(inputTokens(tokens)) : '–'}</td>
                <td className="text-end font-mono">{tokens ? formatCount(tokens.output) : '–'}</td>
                <td className={failed ? 'tone-error' : 'text-muted'}>{failed ? 'error' : 'ok'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  )
}
