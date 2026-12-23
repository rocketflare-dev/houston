import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { assignSeries, seriesVar } from '../../shared/colors'
import { niceTicks } from '../../shared/chart'
import { DEFAULT_COLUMNS } from '../../shared/columns'
import { formatDuration, formatMs, formatPercent, formatTime, toMs } from '../../shared/format'
import { CATEGORY_INFO, categoryBreakdown, SPAN_CATEGORIES, categoryVar, spanCategory, spanChips, spanSuffix, splitAttributes, type CategoryShare, type SpanCategory } from '../../shared/span-types'
import { EXPLORER_PATH, parseTraceSearch, stateToSearch, defaultState, traceHref, valueFilter, type ExplorerState } from '../../shared/query/url'
import type { TraceResponse } from '../../shared/query/responses'
import { isError } from '../../shared/signals'
import { traceEvents, type TraceEvent } from '../../shared/trace-events'
import { barBox, layoutWaterfall, visibleRows, type WaterfallRow } from '../../shared/waterfall'
import { attrField, Drawer, KeyValues, objectEntries, RawJson, Section, type FilterAction } from '../components/Detail'
import { EventList } from '../components/EventList'
import { IssueLink, useIssueIdentity } from '../components/IssueParts'
import { ResultsTable, Service, shownColumns, spanTarget, type Column, type Row } from '../components/Results'
import { RowDetail } from '../components/RowDetail'
import { PageHeader, useRefreshControl } from '../components/PageChrome'
import { Chips, SpanTypeIcon, SqlBlock } from '../components/SpanType'
import { Empty, ErrorState, Loading } from '../components/States'
import { api, ApiError, withProject } from '../lib/api'
import { useProjectParam } from '../lib/explorer'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'
import { useColorBy, type ColorBy } from '../store/waterfall'

type Span = Row & { span_id: string; parent_span_id?: string | null; trace_id: string; ts: string }
type TraceResult = Omit<TraceResponse, 'spans'> & { spans: Span[] }

/** Logs are looked for this far either side of the trace. */
const LOG_PAD_MS = 60_000

/** /traces/:id?ts=<hint>&span=<selected>: the waterfall, the selected span's details, and the trace's logs. */
export function Trace({ traceId }: { traceId: string }) {
  const project = useProjectParam()
  const search = useSearch()
  const { ts: hint, durMs, span: spanParam } = parseTraceSearch(search)
  // always send the time hint: without one the API looks ± 1 h around now. With the root's duration (a link from the
  // Traces list) it searches just the root's minutes.
  const ts = String(hint ?? Date.now())
  const q = `ts=${ts}${durMs !== undefined ? `&dur=${durMs}` : ''}`
  const trace = useAsync(project ? `${project}|${traceId}|${q}` : null, (signal) => api<TraceResult>(withProject(`/traces/${traceId}?${q}`, project!), { signal }))
  useRefreshControl(trace.reload)
  const wf = useMemo(() => layoutWaterfall(trace.data?.spans ?? []), [trace.data])
  const colors = useMemo(() => assignSeries(wf.services), [wf])
  const color = useCallback((s: unknown) => colors.get(String(s ?? '')), [colors])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [log, setLog] = useState<Row | null>(null)
  const { colorBy, setColorBy } = useColorBy()
  // a legend item picked: its spans stand out, the rest dim
  const [focus, setFocus] = useState<SpanCategory | null>(null)
  useEffect(() => setFocus(null), [traceId])
  const breakdown = useMemo(() => categoryBreakdown(wf.rows, wf.total), [wf])
  const spanById = useMemo(() => new Map(wf.rows.map((r) => [r.span.span_id, r.span])), [wf])

  const select = (id: string | null) => {
    const p = new URLSearchParams(location.search)
    if (id) p.set('span', id)
    else p.delete('span')
    setLog(null)
    navigate(`${location.pathname}?${p}`, true)
  }
  const selected = spanParam ? (wf.rows.find((r) => r.span.span_id === spanParam) ?? null) : null

  const logsBody = trace.data && wf.rows.length ? { signal: 'logs', timeRange: { from: Math.floor(wf.start - LOG_PAD_MS), to: Math.ceil(wf.end + LOG_PAD_MS) }, filters: [{ field: 'trace_id', op: 'eq', value: traceId }], orderBy: { field: 'ts', dir: 'asc' }, limit: 500 } : null
  const logs = useAsync(project && logsBody ? JSON.stringify([project, logsBody]) : null, (signal) => api<{ rows: Row[] }>(withProject('/query', project!), { body: logsBody, signal }))
  const logsBySpan = useMemo(() => {
    const m = new Map<string, number>()
    for (const l of logs.data?.rows ?? []) if (typeof l.span_id === 'string') m.set(l.span_id, (m.get(l.span_id) ?? 0) + 1)
    return m
  }, [logs.data])

  const eventsBySpan = useMemo(() => {
    const m = new Map<string, TraceEvent[]>()
    for (const e of traceEvents(trace.data?.spans ?? [], logs.data?.rows ?? [], wf.start)) (m.get(e.spanId) ?? m.set(e.spanId, []).get(e.spanId)!).push(e)
    return m
  }, [trace.data, logs.data, wf.start])

  // "filter by" from a span: the Traces search with that value, around this trace
  const onFilter: FilterAction = (field, value, exclude) => {
    const st: ExplorerState = { ...defaultState('spans'), project: project ?? undefined, range: { from: Math.floor(wf.start - 30 * 60_000), to: Math.ceil(wf.end + 30 * 60_000) }, filters: [valueFilter(field, value, exclude)], allSpans: true }
    navigate('/traces?' + stateToSearch(st, 'spans'))
  }
  const onLogFilter: FilterAction = (field, value, exclude) => {
    const st: ExplorerState = { ...defaultState('logs'), project: project ?? undefined, range: { from: Math.floor(wf.start - 30 * 60_000), to: Math.ceil(wf.end + 30 * 60_000) }, filters: [valueFilter(field, value, exclude)] }
    navigate(EXPLORER_PATH + '?' + stateToSearch(st))
  }

  const root = wf.rows[0]?.span
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            <a href={`/traces${project ? `?project=${project}` : ''}`} onClick={onLinkClick} className="link link-hover text-muted font-normal">
              Traces
            </a>
            <span className="text-muted" aria-hidden>
              /
            </span>
            <span className="max-w-[60ch] truncate font-mono text-[13px]">
              {root ? String(root.name) : traceId}
              {root && spanTarget(root) && <span className="text-muted font-normal"> {spanTarget(root)}</span>}
            </span>
          </span>
        }
      >
        {trace.data && (
          <dl className="text-muted flex items-center gap-4 text-[12px]">
            <div className="flex gap-1">
              <dt>Duration</dt>
              <dd className="text-base-content font-mono">{formatMs(wf.total)}</dd>
            </div>
            <div className="flex gap-1">
              <dt>Spans</dt>
              <dd className="text-base-content font-mono">{wf.rows.length}</dd>
            </div>
            <div className="flex gap-1">
              <dt>Errors</dt>
              <dd className={`font-mono ${wf.errors ? 'tone-error font-semibold' : 'text-base-content'}`}>{wf.errors}</dd>
            </div>
            {breakdown.length > 1 && (
              <div className="flex gap-1">
                <dt className="sr-only">Time by span type</dt>
                <dd className="flex gap-3">
                  {breakdown
                    .filter((b) => b.category !== (root && spanCategory(root)))
                    .slice(0, 3)
                    .map((b) => (
                      <span key={b.category} className="text-base-content flex items-center gap-1 whitespace-nowrap">
                        <SpanTypeIcon category={b.category} labelled={false} />
                        {CATEGORY_INFO[b.category].short} <span className="font-mono">{shareText(b)}</span>
                      </span>
                    ))}
                </dd>
              </div>
            )}
            <div className="flex gap-1">
              <dt>Started</dt>
              <dd className="text-base-content font-mono">{formatTime(wf.start, { date: true })}</dd>
            </div>
          </dl>
        )}
      </PageHeader>
      {trace.error ? (
        trace.error instanceof ApiError && trace.error.code === 'not_found' ? (
          <Empty>
            No spans for trace <span className="font-mono">{traceId}</span> {durMs !== undefined ? 'around its root span at' : 'within an hour of'} {formatTime(Number(ts), { date: true, millis: false })}. Spans take a minute or two to become searchable; try again shortly.
          </Empty>
        ) : (
          <ErrorState error={trace.error} onRetry={trace.reload} />
        )
      ) : !trace.data ? (
        <Loading label="Loading trace…" />
      ) : (
        <div className="split min-h-0 flex-1">
          <div className="flex min-h-0 flex-col overflow-auto bg-base-100">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-base-300 px-3 py-1.5 text-[12px]">
              <span className="text-muted font-mono">{traceId}</span>
              <ul className="flex flex-wrap gap-x-3" aria-label="Services">
                {wf.services.map((s) => (
                  <li key={s}>
                    <Service name={s} step={color(s)} />
                  </li>
                ))}
              </ul>
              <span className="ms-auto flex items-center gap-1">
                <span className="text-muted" id="wf-color-by">
                  Colour by
                </span>
                <span className="join" role="group" aria-labelledby="wf-color-by">
                  {(['type', 'service'] as const).map((c) => (
                    <button key={c} type="button" className={`btn btn-xs join-item ${colorBy === c ? 'btn-active' : ''}`} aria-pressed={colorBy === c} onClick={() => setColorBy(c)}>
                      {c === 'type' ? 'Type' : 'Service'}
                    </button>
                  ))}
                </span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setCollapsed(new Set())}>
                  Expand all
                </button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setCollapsed(new Set(wf.rows.filter((r) => r.depth >= 1 && r.children).map((r) => r.span.span_id)))}>
                  Collapse
                </button>
              </span>
            </div>
            {breakdown.length > 0 && (
              <ul className="type-legend flex flex-wrap items-center gap-1 border-b border-base-300 px-2 py-1 text-[12px]" aria-label="Span types: pick one to highlight its spans">
                {[...breakdown]
                  .sort((a, b) => SPAN_ORDER(a.category) - SPAN_ORDER(b.category))
                  .map((b) => (
                    <li key={b.category}>
                      <button type="button" className="btn btn-ghost btn-xs gap-1 font-normal" aria-pressed={focus === b.category} title={`${CATEGORY_INFO[b.category].label}: ${b.count} span${b.count === 1 ? '' : 's'}, running ${formatPercent(b.share)} of the trace`} onClick={() => setFocus(focus === b.category ? null : b.category)}>
                        <SpanTypeIcon category={b.category} labelled={false} />
                        <span>{CATEGORY_INFO[b.category].short}</span>
                        <span className="text-muted font-mono">
                          {b.count} · {formatMs(b.ms)}
                        </span>
                      </button>
                    </li>
                  ))}
                {focus && (
                  <li>
                    <button type="button" className="btn btn-ghost btn-xs text-muted font-normal" onClick={() => setFocus(null)}>
                      Clear
                    </button>
                  </li>
                )}
              </ul>
            )}
            <Waterfall rows={wf.rows} total={wf.total} collapsed={collapsed} setCollapsed={setCollapsed} selected={selected?.span.span_id ?? null} onSelect={(id) => select(id === spanParam ? null : id)} color={color} logsBySpan={logsBySpan} eventsBySpan={eventsBySpan} colorBy={colorBy} focus={focus} />
            <section className="border-t border-base-300" aria-label="Logs in this trace">
              <h2 className="text-muted flex h-8 items-center gap-2 px-3 text-[11px] font-medium uppercase tracking-wide">
                Logs in this trace
                {logs.data && <span className="font-mono normal-case">{logs.data.rows.length}</span>}
                {logs.data && project && (
                  <a className="link ms-auto text-[12px] font-normal normal-case tracking-normal" onClick={onLinkClick} href={EXPLORER_PATH + '?' + stateToSearch({ ...defaultState('logs'), project, range: logsBody!.timeRange, filters: [{ field: 'trace_id', op: 'eq', value: traceId }] })}>
                    Open in Explorer
                  </a>
                )}
              </h2>
              {logs.error ? (
                <ErrorState error={logs.error} onRetry={logs.reload} />
              ) : !logs.data ? (
                <Loading label="Loading logs…" />
              ) : !logs.data.rows.length ? (
                <Empty>No logs carry this trace id.</Empty>
              ) : (
                <ResultsTable rows={logs.data.rows} columns={logColumns(logs.data.rows, color, spanById, (id) => select(id))} selected={log} onSelect={(r) => setLog(r === log ? null : r)} label="Logs in this trace" />
              )}
            </section>
          </div>
          {log ? (
            <RowDetail row={log} signal="logs" project={project} onFilter={onLogFilter} onClose={() => setLog(null)} />
          ) : selected ? (
            <SpanDetail row={selected} traceStart={wf.start} project={project} onFilter={onFilter} onLogFilter={onLogFilter} events={eventsBySpan.get(selected.span.span_id) ?? []} onClose={() => select(null)} color={color} logs={logsBySpan.get(selected.span.span_id) ?? 0} />
          ) : null}
        </div>
      )}
    </div>
  )
}

const INDENT = 12
const SPAN_ORDER = (c: SpanCategory) => SPAN_CATEGORIES.indexOf(c)
/** `3 · 15 ms (88%)` */
const shareText = (b: CategoryShare) => `${b.count} · ${formatMs(b.ms)} (${formatPercent(b.share)})`
/** About one 11px mono character, for "does the duration fit inside the bar". */
const CHAR_PX = 6.7

/** The trace's logs: the Explorer's default columns (empty ones step aside) plus the span each came from, which selects it. */
function logColumns(rows: Row[], color: (s: unknown) => number | undefined, spans: Map<string, Span>, onSpan: (id: string) => void): Column[] {
  const base = shownColumns('logs', DEFAULT_COLUMNS.logs, rows, { color })
  const span: Column = {
    key: 'span',
    label: 'Span',
    className: 'w-48 max-w-48',
    cell: (r) => {
      const sp = spans.get(String(r.span_id ?? ''))
      if (!sp) return r.span_id ? <span className="text-muted font-mono text-[11px]">not in trace</span> : null
      return (
        <button
          type="button"
          className="link link-hover flex max-w-full min-w-0 items-center gap-1 font-mono text-[12px]"
          title={`Select span ${String(sp.name ?? sp.span_id)}`}
          onClick={(e) => {
            e.stopPropagation()
            onSpan(sp.span_id)
          }}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <SpanTypeIcon category={spanCategory(sp)} />
          <span className="truncate">{String(sp.name ?? sp.span_id)}</span>
        </button>
      )
    },
  }
  return [base[0], span, ...base.slice(1)]
}

function Waterfall({
  rows,
  total,
  collapsed,
  setCollapsed,
  selected,
  onSelect,
  color,
  logsBySpan,
  eventsBySpan,
  colorBy,
  focus,
}: {
  rows: WaterfallRow<Span>[]
  total: number
  collapsed: Set<string>
  setCollapsed(s: Set<string>): void
  selected: string | null
  onSelect(id: string): void
  color(s: unknown): number | undefined
  logsBySpan: Map<string, number>
  eventsBySpan: Map<string, TraceEvent[]>
  colorBy: ColorBy
  focus: SpanCategory | null
}) {
  const shown = visibleRows(rows, collapsed)
  const ticks = niceTicks(total, 5).filter((t) => t === 0 || t <= total * 0.9)
  const list = useRef<HTMLUListElement>(null)
  // the timeline's width in px, so a duration label goes inside its bar when it fits
  const track = useRef<HTMLSpanElement>(null)
  const [trackPx, setTrackPx] = useState(0)
  useEffect(() => {
    const el = track.current
    if (!el) return
    const ro = new ResizeObserver(() => setTrackPx(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const toggle = (id: string, open?: boolean) => {
    const n = new Set(collapsed)
    if (open ?? n.has(id)) n.delete(id)
    else n.add(id)
    setCollapsed(n)
  }
  // keep the selected span in view when it changes from outside (a link with &span=, a log's span)
  useEffect(() => {
    if (selected) list.current?.querySelector(`[data-span="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  const onKey = (e: React.KeyboardEvent<HTMLLIElement>, r: WaterfallRow<Span>) => {
    const el = e.currentTarget
    const move = (to: Element | null) => (to as HTMLElement | null)?.focus()
    if (e.key === 'ArrowDown') move(el.nextElementSibling)
    else if (e.key === 'ArrowUp') move(el.previousElementSibling)
    else if (e.key === 'ArrowRight' && r.children) toggle(r.span.span_id, true)
    else if (e.key === 'ArrowLeft' && r.children) toggle(r.span.span_id, false)
    else if (e.key === 'Enter' || e.key === ' ') onSelect(r.span.span_id)
    else return
    e.preventDefault()
  }
  const pct = (ms: number) => (total > 0 ? (ms / total) * 100 : 0)
  return (
    <div className="flex-none" style={{ '--wf-label': 'clamp(15rem, 42%, 30rem)' } as React.CSSProperties}>
      <div className="wf-row sticky inset-bs-0 z-[1] h-6 cursor-default border-b border-base-300 bg-[var(--surface-inset)]" aria-hidden>
        <span className="text-muted px-3 text-[11px] font-medium">Span</span>
        <span ref={track} className="relative h-full me-16">
          {ticks.map((t) => (
            <span key={t} className="chart-tick text-muted absolute inset-bs-0 flex h-full items-center ps-1 font-mono text-[10px] whitespace-nowrap" style={{ insetInlineStart: `${(t / (total || 1)) * 100}%` }}>
              {t === 0 ? '0' : formatMs(t)}
            </span>
          ))}
        </span>
      </div>
      <ul ref={list} role="tree" aria-label="Spans">
        {shown.map((r) => {
          const s = r.span
          const box = barBox(r, total)
          const err = isError('spans', s)
          const isCollapsed = collapsed.has(s.span_id) && r.children > 0
          const nLogs = logsBySpan.get(s.span_id) ?? 0
          const events = eventsBySpan.get(s.span_id) ?? []
          const step = color(s.service)
          const cat = spanCategory(s)
          const suffix = spanSuffix(s, cat)
          const serviceVar = step ? seriesVar(step) : 'var(--text-muted)'
          const dur = formatDuration(Number(s.duration_ns))
          // inside the bar on type colours (body text on their tints is contrast-tested, hatched too) when it fits
          const inside = colorBy === 'type' && (box.width / 100) * trackPx >= dur.length * CHAR_PX + 12
          const self = r.gaps.reduce((a, g) => a + g.duration, 0)
          return (
            <li
              key={s.span_id}
              data-span={s.span_id}
              data-dim={!!focus && focus !== cat}
              role="treeitem"
              aria-level={r.depth + 1}
              aria-expanded={r.children ? !isCollapsed : undefined}
              aria-selected={selected === s.span_id}
              tabIndex={selected === s.span_id || (!selected && r === shown[0]) ? 0 : -1}
              className="wf-row"
              onClick={() => onSelect(s.span_id)}
              onKeyDown={(e) => onKey(e, r)}
            >
              <span className="flex min-w-0 items-center gap-1 pe-2" style={{ paddingInlineStart: 6 + r.depth * INDENT }}>
                {r.children ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    className="text-muted w-4 flex-none text-center text-[10px]"
                    aria-label={isCollapsed ? 'Expand' : 'Collapse'}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggle(s.span_id)
                    }}
                  >
                    {isCollapsed ? '▸' : '▾'}
                  </button>
                ) : (
                  <span className="w-4 flex-none" />
                )}
                <SpanTypeIcon category={cat} />
                <span className="swatch" style={{ background: serviceVar }} title={String(s.service ?? '')} aria-hidden />
                <span className={`min-w-0 shrink truncate font-mono text-[12px] ${err ? 'tone-error font-semibold' : ''}`} title={suffix.title}>
                  {String(s.name ?? '')}
                </span>
                {err && <span className="sr-only">(error)</span>}
                {suffix.text && (
                  <span className="text-muted min-w-0 shrink-[2] truncate font-mono text-[11px]" title={suffix.title ?? suffix.text}>
                    {suffix.text}
                  </span>
                )}
                <span className="text-muted min-w-8 shrink-[3] truncate text-[11px]">{String(s.service ?? '')}</span>
                {isCollapsed && <span className="text-muted flex-none font-mono text-[11px]">+{r.children}</span>}
                {r.errorBelow && isCollapsed && (
                  <span className="tone-error flex-none text-[11px]" title="An error below">
                    ●
                  </span>
                )}
                {events.length > 0 && (
                  <span className="sr-only">
                    , {events.length} event{events.length === 1 ? '' : 's'}: {events.map((e) => e.name).join(', ')}
                  </span>
                )}
                {nLogs > 0 && (
                  <span className="text-muted ms-auto flex-none font-mono text-[10px]" title={`${nLogs} log${nLogs === 1 ? '' : 's'}`}>
                    {nLogs} log{nLogs === 1 ? '' : 's'}
                  </span>
                )}
                {r.orphan && (
                  <span className="text-muted flex-none text-[10px]" title="Its parent span isn't in this trace (yet)">
                    orphan
                  </span>
                )}
              </span>
              <span className="relative h-full me-16" style={{ '--bar': colorBy === 'type' ? categoryVar(cat) : serviceVar } as React.CSSProperties}>
                {ticks.map((t) => (
                  <span key={t} className="wf-grid" style={{ insetInlineStart: `${(t / (total || 1)) * 100}%` }} aria-hidden />
                ))}
                <span className="wf-bar" data-error={err} title={r.children ? `${dur}, ${formatMs(self)} of it with no child span running (striped)` : undefined} style={{ insetInlineStart: `${box.left}%`, inlineSize: `${box.width}%` }} />
                {r.gaps.map((g, i) => (
                  <span key={i} className="wf-self" style={{ insetInlineStart: `${pct(g.offset)}%`, inlineSize: `${pct(g.duration)}%` }} aria-hidden />
                ))}
                <span className={`absolute inset-bs-0 flex h-full items-center font-mono text-[11px] whitespace-nowrap pointer-events-none ${inside ? 'ps-2' : 'text-muted ps-1'}`} style={{ insetInlineStart: `${inside ? box.left : box.left + box.width}%` }}>
                  {dur}
                </span>
                {events.map((e, i) => (
                  <span key={i} className="wf-event" data-error={e.error} title={`${e.name} at +${formatMs(e.offset)}${e.message ? `: ${e.message}` : ''}`} style={{ insetInlineStart: `${Math.min(100, Math.max(0, pct(e.offset)))}%` }} aria-hidden />
                ))}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** A span status worth showing: OK when explicitly set, ERROR in the error colour; UNSET (the default) says nothing. */
function StatusBadge({ value }: { value: unknown }) {
  if (value === 'ERROR') return <span className="tone-error font-mono text-[11px] font-semibold">ERROR</span>
  if (value === 'OK') return <span className="text-muted font-mono text-[11px]">OK</span>
  return null
}

const TYPE_SECTION: Partial<Record<SpanCategory, string>> = { db: 'Database', ai: 'Gen AI', 'http-server': 'HTTP', 'http-client': 'HTTP', messaging: 'Queue', scheduled: 'Schedule', rpc: 'RPC' }

function SpanDetail({ row, traceStart, project, onFilter, onLogFilter, onClose, color, logs, events }: { row: WaterfallRow<Span>; events: TraceEvent[]; onLogFilter: FilterAction; traceStart: number; project: string | null; onFilter: FilterAction; onClose(): void; color(s: unknown): number | undefined; logs: number }) {
  const s = row.span
  const cat = spanCategory(s)
  const links = Array.isArray(s.links) ? (s.links as Record<string, unknown>[]) : []
  const has = (k: string) => s[k] !== null && s[k] !== undefined && s[k] !== ''
  const pick = (keys: readonly string[]): [string, unknown][] => keys.filter(has).map((k) => [k, s[k]])
  const fields = pick(['name', 'kind', ...(s.status === 'UNSET' ? [] : ['status']), 'status_message', 'http_method', 'http_route', 'http_status'])
  const details = pick(['service', 'env', 'host', 'service_version', 'scope', 'span_id', 'parent_span_id'])
  const { typed, rest } = splitAttributes(s, cat)
  const attrs = (s.attributes && typeof s.attributes === 'object' ? s.attributes : {}) as Record<string, unknown>
  const query = cat === 'db' && typeof attrs['db.query.text'] === 'string' ? attrs['db.query.text'] : null
  const chips = spanChips(s, cat)
  const issue = useIssueIdentity('spans', s, project)
  return (
    <Drawer
      label="Span details"
      onClose={onClose}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <SpanTypeIcon category={cat} labelled={false} />
          <span className="text-muted flex-none text-[11px] font-medium uppercase tracking-wide">{CATEGORY_INFO[cat].label}</span>
          <StatusBadge value={s.status} />
          <span className={`truncate font-mono text-[12px] ${s.status === 'ERROR' ? 'tone-error' : ''}`}>{String(s.name)}</span>
        </span>
      }
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-base-300 px-3 py-2 text-[12px]">
        <Service name={s.service} step={color(s.service)} />
        <span>
          <span className="text-muted">duration </span>
          <span className="font-mono">{formatDuration(Number(s.duration_ns))}</span>
        </span>
        <span>
          <span className="text-muted">starts at </span>
          <span className="font-mono">+{formatMs(toMs(s.ts) - traceStart)}</span>
        </span>
        <span className="text-muted font-mono">{formatTime(toMs(s.ts), { date: true })}</span>
        {logs > 0 && <span className="text-muted">{logs} log{logs === 1 ? '' : 's'} from this span</span>}
      </div>
      {s.status === 'ERROR' && s.status_message != null && <p className="tone-error border-b border-base-300 px-3 py-2 font-mono text-[12px] break-words">{String(s.status_message)}</p>}
      {issue && (
        <div className="flex min-h-10 items-center gap-2 border-b border-base-300 px-3 py-2">
          <IssueLink identity={issue} project={project} />
          <span className="text-muted text-[12px]">Every time this error happened</span>
        </div>
      )}
      {(query || chips.length > 0) && (
        <div className="border-b border-base-300">
          {query && <SqlBlock text={query} />}
          <Chips chips={chips} />
        </div>
      )}
      {typed.length > 0 && (
        <Section title={TYPE_SECTION[cat] ?? CATEGORY_INFO[cat].label}>
          <KeyValues entries={typed} field={attrField('attr')} onFilter={onFilter} />
        </Section>
      )}
      <Section title="Fields">
        <KeyValues entries={fields} field={(k) => k} onFilter={onFilter} />
        {details.length > 0 && (
          <details className="pbs-1">
            <summary className="text-muted cursor-pointer px-3 text-[11px]">
              Details <span className="font-mono">{details.map(([k]) => k).join(', ')}</span>
            </summary>
            <KeyValues entries={details} field={(k) => k} onFilter={onFilter} />
          </details>
        )}
      </Section>
      <Section title={typed.length ? 'Other attributes' : 'Attributes'}>
        <KeyValues entries={rest} field={attrField('attr')} onFilter={onFilter} empty="No attributes." />
      </Section>
      <Section title={`Events (${events.length})`}>
        <EventList events={events} onFilter={onLogFilter} />
      </Section>
      <Section title={`Links (${links.length})`}>
        {!links.length ? (
          <p className="text-muted px-3 py-1">No links.</p>
        ) : (
          <ul className="flex flex-col gap-1 px-3 font-mono text-[12px]">
            {links.map((l, i) => (
              <li key={i}>
                {typeof l.trace_id === 'string' && /^[0-9a-f]{32}$/.test(l.trace_id) ? (
                  <a className="link" href={traceHref(l.trace_id, { ts: s.ts, span_id: l.span_id }, project, { span: true })} onClick={onLinkClick}>
                    {l.trace_id}
                  </a>
                ) : (
                  <span>{JSON.stringify(l)}</span>
                )}
                {objectEntries(l.attributes).length > 0 && <KeyValues entries={objectEntries(l.attributes)} />}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Resource">
        <KeyValues entries={objectEntries(s.resource)} field={attrField('res')} onFilter={onFilter} empty="No resource attributes." />
      </Section>
      <RawJson value={s} />
    </Drawer>
  )
}
