import { useCallback, useMemo, useRef, useState } from 'react'
import { candidateEvidence, DB_KIND_LABEL, DB_KINDS, exampleTraces, sortStatements, statementKey, type DbCandidate, type DbTotals, type DbKind, type DbSort, type DbStatement, type TraceRef } from '../../shared/db-insights'
import { dbHistogram, matchesText, narrowDb, openStatement, parseDbView, statementFilter, statementTags, withDbView, type DbView } from '../../shared/db-view'
import { formatCount, formatDuration, formatPercent } from '../../shared/format'
import { ALL_PROJECTS } from '../../shared/project-scope'
import type { TimeRange } from '../../shared/query/ast'
import { withRange } from '../../shared/query/range'
import type { DbQueriesResponse } from '../../shared/query/responses'
import { defaultState, EXPLORER_PATH, stateToSearch, traceHref } from '../../shared/query/url'
import { capRange } from '../../shared/table-view'
import type { ProjectName } from '../../shared/types'
import { Drawer, KeyValues, Section } from '../components/Detail'
import { HistogramPanel } from '../components/HistogramPanel'
import { Icon } from '../components/Icon'
import { PageBar, PageTitle, useRefreshControl, useTimeControl } from '../components/PageChrome'
import { onRowKey } from '../components/Results'
import { StoredSql } from '../components/SpanSql'
import { SpanTypeIcon } from '../components/SpanType'
import { Empty, ErrorState, Loading, Notice } from '../components/States'
import { Choice, ProjectLink, RangeCut, SortHead, Stat, StatStrip } from '../components/Usage'
import { api, withProject } from '../lib/api'
import { useGlobalRange, useResolvedRange, useSlashFocus } from '../lib/explorer'
import { useProjectScope } from '../lib/project'
import { navigate, onLinkClick, useSearch } from '../lib/router'
import { useAsync } from '../lib/useAsync'

/** Candidates shown before "Show all"; one or two more aren't worth a button. */
const FIRST = 5
const SPARE = 2

const hrefOf = (patch: Partial<DbView>) => `/database?${withDbView(location.search, patch)}`
const openHref = (s: { project: ProjectName; id: string }, every: boolean) => hrefOf({ statement: s.id, in: every ? s.project.slug : null })
const narrowHref = (slug: string) => `/database?${narrowDb(location.search, slug)}`
const refHref = (t: TraceRef, project: string | null) => traceHref(t.traceId, { ts: t.ts, span_id: t.spanId }, project, { span: true })
/** `~` marks a percentile of a statement whose groups were counted apart (`approximate`). */
const percentile = (s: DbStatement, ns: number) => `${s.approximate ? '~' : ''}${formatDuration(ns)}`
const APPROXIMATE = 'Approximate: the highest of the groups this statement was counted in'

/** Database statements, of one project or of every one together: how much time they take, what to optimise first, and one statement's details. */
export function Database() {
  const project = useProjectScope()
  // keyed: one project's numbers never show under another's name
  return <DatabasePage key={project} project={project} />
}

function DatabasePage({ project }: { project: string | null }) {
  const every = project === ALL_PROJECTS
  const search = useSearch()
  const view = useMemo(() => parseDbView(search), [search])
  const chosen = useGlobalRange()
  const { range, cut } = capRange(chosen)
  const [nonce, setNonce] = useState(0)
  const window = useResolvedRange(range, `${nonce}`)
  const setRange = (r: TimeRange) => navigate(`/database?${withRange(location.search, r)}`)
  useTimeControl(chosen, setRange)
  useRefreshControl(() => setNonce((n) => n + 1))
  const r = useAsync(project ? JSON.stringify([window, nonce]) : null, (signal) => api<DbQueriesResponse>(withProject(`/db/queries?from=${window.from}&to=${window.to}`, project!), { signal }))
  const data = r.data
  const set = (patch: Partial<DbView>, replace = false) => navigate(hrefOf(patch), replace)
  const close = useCallback(() => navigate(hrefOf({ statement: null }), true), [])
  const find = useRef<HTMLInputElement>(null)
  useSlashFocus(find)

  const hist = useMemo(() => ({ data: data && dbHistogram(data, view.chart), error: null, loading: r.loading, reload: r.reload }), [data, view.chart, r.loading, r.reload])
  const tags = useMemo(() => statementTags(data?.queries ?? []), [data])
  const byKey = useMemo(() => new Map(data?.queries.map((s) => [statementKey(s), s])), [data])
  const totals = useMemo(() => new Map(data?.projects.map((p) => [p.project.slug, p.totals])), [data])
  const open = openStatement(view, project)
  const statements = useMemo(() => sortStatements((data?.queries ?? []).filter((s) => matchesText(s, view.q)), view.sort, view.reverse), [data, view.q, view.sort, view.reverse])
  const candidates = useMemo(() => (data?.candidates ?? []).filter((c) => matchesText(byKey.get(statementKey(c)) ?? { summary: c.summary, operation: null, table: null }, view.q)), [data, byKey, view.q])
  const t = data?.totals
  const none = r.loading ? '…' : '–'

  return (
    <div className="flex h-full flex-col">
      <PageTitle>Database</PageTitle>
      <PageBar>
        <input ref={find} type="search" className="input input-sm w-72" placeholder="Filter by statement or table ( / )" aria-label="Filter by statement or table" maxLength={100} value={view.q} onChange={(e) => set({ q: e.target.value }, true)} />
        <div className="ms-auto">
          <Choice label="Chart" value={view.chart} options={[{ value: 'time', label: 'Database time' }, { value: 'calls', label: 'Calls' }]} onChange={(chart) => set({ chart }, true)} />
        </div>
      </PageBar>
      <StatStrip loading={r.loading} meta={data?.meta}>
        <Stat label="Database time" title="Every call’s duration added up: calls that ran at the same time count each">{t ? formatDuration(t.totalNs) : none}</Stat>
        <Stat label="Calls">{t ? formatCount(t.calls) : none}</Stat>
        <Stat label="p95">{t ? (t.calls ? formatDuration(t.p95Ns) : '–') : none}</Stat>
        <Stat label="Errors" bad={!!t?.errors}>{t ? (t.errors ? `${formatCount(t.errors)} (${formatPercent(t.errors / t.calls)})` : '0') : none}</Stat>
        <Stat label="Statements">{t ? `${t.truncated ? '~' : ''}${formatCount(t.statements)}` : none}</Stat>
      </StatStrip>
      {cut && <RangeCut />}
      {!!t?.unreadable && <Notice>{formatCount(t.unreadable)} of the calls have attributes too large to read. They are grouped by span name, without their rows or SQL.</Notice>}
      {t?.truncated && every && (
        <Notice>
          More statements ran than the {data!.queries.length} listed: those with the most time, the first by every other column, and some of each project. Left out are some of{' '}
          {data!.projects.filter((p) => p.totals.truncated).map((p) => `${p.project.name} (${formatCount(data!.queries.filter((s) => s.project.slug === p.project.slug).length)} of about ${formatCount(p.totals.statements)} listed)`).join(', ')}. The totals and the chart cover every call.
        </Notice>
      )}
      {t?.truncated && !every && <Notice>Only the {data!.queries.length} statements with the most time are listed and looked at, of about {formatCount(t.statements)}. The totals and the chart cover every call.</Notice>}
      {!!t?.calls && (
        <div className="flex-none border-b border-base-300 bg-base-100 px-3 pbs-1 pbe-2">
          <HistogramPanel hist={hist} from={window.from} to={window.to} field={undefined} agg={view.chart === 'calls' ? { fn: 'count' } : { fn: 'sum', field: 'duration_ns' }} height={110} onZoom={setRange} label={view.chart === 'calls' ? 'Database calls over time' : 'Database time over time'} />
        </div>
      )}
      <div className="split min-h-0 flex-1">
        <div className="usage-pane min-h-0 bg-base-100">
          {r.error ? (
            <ErrorState error={r.error} onRetry={r.reload} />
          ) : !data ? (
            r.loading ? <Loading /> : <Empty>Pick a project.</Empty>
          ) : !data.totals.calls ? (
            <NoCalls every={every} />
          ) : (
            <>
              <Candidates list={candidates} filtered={!!view.q} view={view} open={open?.key ?? null} tags={tags} every={every} onKinds={(kinds) => set({ kinds }, true)} />
              <section aria-labelledby="db-statements">
                <h2 id="db-statements" className="usage-head">
                  Statements <span className="text-muted font-mono font-normal">{statements.length < data.queries.length ? `${statements.length} of ${data.queries.length}` : statements.length}</span>
                </h2>
                {statements.length ? (
                  <StatementsTable list={statements} totals={totals} tags={tags} view={view} open={open?.key ?? null} every={every} onOpen={(s) => (statementKey(s) === open?.key ? navigate(hrefOf({ statement: null }), true) : navigate(openHref(s, every), open !== null))} />
                ) : (
                  <Empty>No statement matches “{view.q}”.</Empty>
                )}
              </section>
            </>
          )}
        </div>
        {open && (
          <StatementDrawer key={open.key} id={open.id} data={data} statement={byKey.get(open.key) ?? null} totals={totals.get(open.slug)} tag={tags.get(open.key)} loading={r.loading} project={open.slug} every={every} range={range} onClose={close} />
        )}
      </div>
    </div>
  )
}

const Tag = ({ id }: { id?: string }) => (id ? <span className="text-muted flex-none font-mono text-[11px]" title="The start of its id: other statements share this summary">{id}</span> : null)

function NoCalls({ every }: { every: boolean }) {
  return (
    <Empty>
      <p>No database calls{every && ' in any project'} in this time range. A wider one may have some; otherwise wrap the driver with the client, or use any OpenTelemetry instrumentation of it:</p>
      <pre className="panel mt-3 inline-block max-w-full overflow-x-auto px-3 py-2 text-start font-mono text-[12px]">
        {`span kind CLIENT, with the attributes
  db.system.name                 postgresql
  db.query.summary               SELECT orders
  db.query.text                  SELECT id FROM orders WHERE …
  db.response.returned_rows      20`}
      </pre>
      <p className="mt-3">Only <span className="font-mono">db.system.name</span> is needed. See docs/sending-data.md. New spans show here after a minute or two.</p>
    </Empty>
  )
}

function Candidates({ list, filtered, view, open, tags, every, onKinds }: { list: DbCandidate[]; filtered: boolean; view: DbView; open: string | null; tags: Map<string, string>; every: boolean; onKinds(kinds: DbKind[]): void }) {
  const [all, setAll] = useState(false)
  const shown = view.kinds.length ? list.filter((c) => view.kinds.includes(c.kind)) : list
  const more = shown.length > FIRST + SPARE
  const count = (k: DbKind) => list.filter((c) => c.kind === k).length
  const toggle = (k: DbKind) => onKinds(view.kinds.includes(k) ? view.kinds.filter((x) => x !== k) : [...view.kinds, k])
  return (
    <section className="usage-pinned" aria-labelledby="db-candidates">
      <div className="usage-head flex-wrap">
        <h2 id="db-candidates">What to look at</h2>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Kinds">
          <button type="button" className="btn btn-xs font-normal" aria-pressed={!view.kinds.length} onClick={() => onKinds([])}>
            All <span className="font-mono">{list.length}</span>
          </button>
          {DB_KINDS.map((k) => {
            const n = count(k)
            return (
              <button key={k} type="button" className="btn btn-xs font-normal" aria-pressed={view.kinds.includes(k)} disabled={!n && !view.kinds.includes(k)} onClick={() => toggle(k)}>
                {DB_KIND_LABEL[k]} <span className="font-mono">{n}</span>
              </button>
            )
          })}
        </div>
      </div>
      {shown.length ? (
        <>
          <ol aria-label="Candidates, the most time at stake first">
            {(all || !more ? shown : shown.slice(0, FIRST)).map((c) => (
              <li key={`${c.kind}/${statementKey(c)}`} className="db-candidate" data-open={statementKey(c) === open}>
                <span className="text-end" title="The time a fix could touch, an upper estimate. Kinds overlap, so these don’t add up.">
                  <span className="block font-mono font-semibold">{formatDuration(c.timeAtStakeNs)}</span>
                  <span className="text-muted text-[11px]">at stake</span>
                </span>
                <div className="min-w-0">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <a className="stretch-link truncate font-mono font-semibold" href={openHref(c, every)} onClick={onLinkClick} title={c.summary} aria-current={statementKey(c) === open || undefined}>
                      {c.summary}
                    </a>
                    <Tag id={tags.get(statementKey(c))} />
                    <span className="info-chip flex-none">{DB_KIND_LABEL[c.kind]}</span>
                    {every && (
                      <span className="flex min-w-0 gap-1">
                        <span className="text-muted">in</span>
                        <ProjectLink project={c.project} href={narrowHref(c.project.slug)} className="relative z-1 max-w-40" />
                      </span>
                    )}
                  </div>
                  <p>{candidateEvidence(c, every)}</p>
                  <p className="text-muted">{c.next}</p>
                </div>
                {c.trace && (
                  <a className="btn btn-xs relative z-1" href={refHref(c.trace, c.project.slug)} onClick={onLinkClick} aria-label={`Example trace of ${c.summary}${every ? ` in ${c.project.name}` : ''}: ${DB_KIND_LABEL[c.kind]}`}>
                    Example trace
                  </a>
                )}
              </li>
            ))}
          </ol>
          {more && (
            <button type="button" className="btn btn-ghost btn-xs m-2" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${shown.length}`}
            </button>
          )}
        </>
      ) : list.length || filtered ? (
        <Empty>Nothing to look at matches these filters.</Empty>
      ) : (
        <div className="flex items-start gap-2 p-4">
          <span className="tone-success">
            <Icon name="check" className="size-5" />
          </span>
          <div>
            <p className="font-medium">Nothing stands out in this time range.</p>
            <p className="text-muted">No statement is slow, repeated in a trace, failing, returning many rows or taking much of the database time. A wider range looks at more calls.</p>
          </div>
        </div>
      )}
    </section>
  )
}

const COLUMNS: { by: DbSort; label: string; title?: string }[] = [
  { by: 'total', label: 'Total time' },
  { by: 'calls', label: 'Calls' },
  { by: 'p50', label: 'p50' },
  { by: 'p95', label: 'p95' },
  { by: 'max', label: 'Max' },
  { by: 'errors', label: 'Errors' },
  { by: 'rows', label: 'Rows', title: 'Rows returned per call, on average' },
  { by: 'repeats', label: 'Per trace', title: 'Calls per trace that has it, at p95' },
]

function StatementsTable({ list, totals, tags, view, open, every, onOpen }: { list: DbStatement[]; totals: Map<string, DbTotals>; tags: Map<string, string>; view: DbView; open: string | null; every: boolean; onOpen(s: DbStatement): void }) {
  const head = ({ by, label, title }: (typeof COLUMNS)[number]) => (
    <SortHead key={by} by={by} view={view} text={by === 'statement'} title={title} onSort={(next) => navigate(hrefOf(next), true)}>
      {label}
    </SortHead>
  )
  return (
    <table className="table-dense" aria-label="Statements">
      <thead>
        <tr>
          {head({ by: 'statement', label: 'Statement' })}
          {every && <th scope="col">Project</th>}
          {COLUMNS.slice(0, 1).map(head)}
          <th scope="col" title={every ? 'Of its own project’s database time' : 'Of the database time'}>
            Share
          </th>
          {COLUMNS.slice(1).map(head)}
        </tr>
      </thead>
      <tbody>
        {list.map((s) => {
          const key = statementKey(s)
          const total = totals.get(s.project.slug)?.totalNs ?? 0
          const share = total > 0 ? s.totalNs / total : 0
          const errors = s.errors / s.calls
          return (
            <tr key={key} className="row-select" tabIndex={0} aria-selected={key === open} onClick={() => onOpen(s)} onKeyDown={(e) => onRowKey(e, () => onOpen(s), open !== null)}>
              <td className="w-full max-w-0 min-w-52">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate font-mono text-[12px]" title={s.summary}>
                    {s.summary}
                  </span>
                  <Tag id={tags.get(key)} />
                  {s.operation && !s.summary.toUpperCase().includes(s.operation) && <span className="text-muted flex-none font-mono text-[11px]">{s.operation}</span>}
                </span>
              </td>
              {every && (
                <td className="max-w-40 truncate">
                  <ProjectLink project={s.project} href={narrowHref(s.project.slug)} />
                </td>
              )}
              <td className="text-end font-mono whitespace-nowrap">{formatDuration(s.totalNs)}</td>
              <td className="whitespace-nowrap">
                <span className="flex items-center gap-2">
                  <span className="duration-track" aria-hidden>
                    <span style={{ inlineSize: `${share * 100}%`, background: 'var(--span-db)' }} />
                  </span>
                  <span className="text-muted font-mono">{formatPercent(share)}</span>
                </span>
              </td>
              <td className="text-end font-mono">{formatCount(s.calls)}</td>
              <td className="text-end font-mono whitespace-nowrap" title={s.approximate ? APPROXIMATE : undefined}>{percentile(s, s.p50Ns)}</td>
              <td className="text-end font-mono whitespace-nowrap" title={s.approximate ? APPROXIMATE : undefined}>{percentile(s, s.p95Ns)}</td>
              <td className="text-end font-mono whitespace-nowrap">{formatDuration(s.maxNs)}</td>
              <td className={`text-end font-mono whitespace-nowrap ${s.errors ? 'tone-error' : 'text-muted'}`}>{s.errors ? `${formatCount(s.errors)} (${formatPercent(errors)})` : '0'}</td>
              <td className={`text-end font-mono ${s.rows ? '' : 'text-muted'}`}>{s.rows ? formatCount(Math.round(s.rows.avg)) : '–'}</td>
              <td className="text-end font-mono" title={s.approximate ? APPROXIMATE : undefined}>{percentileCount(s)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

const percentileCount = (s: DbStatement) => `${s.approximate ? '~' : ''}${formatCount(Math.round(s.perTrace.p95))}`

function StatementDrawer({ id, data, statement: s, totals, tag, loading, project, every, range, onClose }: { id: string; data: DbQueriesResponse | undefined; statement: DbStatement | null; /** its project's */ totals?: DbTotals; tag?: string; loading: boolean; project: string; every: boolean; range: TimeRange; onClose(): void }) {
  const candidates = data?.candidates.filter((c) => c.id === id && c.project.slug === project) ?? []
  const filter = s && statementFilter(s)
  const explorer = filter && `${EXPLORER_PATH}?${stateToSearch({ ...defaultState('spans'), project, range, filters: [filter] })}`
  return (
    <Drawer
      label="Statement details"
      onClose={onClose}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <SpanTypeIcon category="db" labelled={false} />
          <span className="truncate font-mono text-[12px]" title={s?.summary}>{s?.summary ?? 'Statement'}</span>
          <Tag id={tag} />
          {every && s && <ProjectLink project={s.project} href={narrowHref(project)} className="max-w-32 flex-none text-[12px] font-normal" />}
        </span>
      }
    >
      {/* the slowest span says who may still carry the SQL, so wait for it before looking */}
      {!data && loading ? <Loading label="Loading the statement…" /> : <StatementSql id={id} statement={s} project={project} />}
      {data && !s && (
        <Empty>
          {totals?.truncated ? 'No numbers for this statement: it has no calls in this time range, or isn’t among those listed.' : 'No calls of this statement in this time range. A wider one may have some.'}
        </Empty>
      )}
      {explorer && (
        <div className="flex min-h-10 items-center gap-2 border-b border-base-300 px-3 py-2">
          <a className="btn btn-primary btn-xs" href={explorer} onClick={onLinkClick}>
            Open in Explorer
          </a>
          <span className="text-muted min-w-0 truncate text-[12px]">{s.idKind === 'hash' ? 'Every call of it' : `Every span named ${s.spanName}`}</span>
        </div>
      )}
      {candidates.length > 0 && (
        <Section title="What to look at">
          <ul className="flex flex-col gap-2 px-3 text-[12px]">
            {candidates.map((c) => (
              <li key={c.kind}>
                <p className="flex items-baseline gap-2">
                  <span className="font-semibold">{DB_KIND_LABEL[c.kind]}</span>
                  <span className="text-muted">
                    <span className="font-mono">{formatDuration(c.timeAtStakeNs)}</span> at stake
                  </span>
                </p>
                <p>{candidateEvidence(c, every)}</p>
                <p className="text-muted">{c.next}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {s && <Numbers s={s} total={totals?.totalNs ?? 0} every={every} />}
      {s && (
        <Section title="Called by">
          {s.callers.length ? (
            <div className="overflow-x-auto">
              <table className="table-dense" aria-label="Callers by path">
                <thead>
                  <tr>
                    <th scope="col">Path</th>
                    <th scope="col" className="text-end">Time</th>
                    <th scope="col" className="text-end">Calls</th>
                  </tr>
                </thead>
                <tbody>
                  {s.callers.map((c) => (
                    <tr key={c.path ?? ''}>
                      <td className="w-full max-w-0 min-w-32 truncate font-mono text-[12px]" title={c.path ?? undefined}>
                        {c.path ?? <span className="text-muted">(unknown)</span>}
                      </td>
                      <td className="text-end font-mono whitespace-nowrap">{formatDuration(c.totalNs)}</td>
                      <td className="text-end font-mono">{formatCount(c.calls)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-muted px-3 py-1">Nothing known.</p>
          )}
          {s.moreCallers > 0 && <p className="text-muted px-3 pbs-1 text-[12px]">And {formatCount(s.moreCallers)} more with less time.</p>}
        </Section>
      )}
      {s && (
        <Section title="Example traces">
          <ul className="flex flex-col gap-0.5 px-3 text-[12px]">
            {exampleTraces(s).map(({ what, trace }) => (
              <li key={what} className="flex items-baseline gap-2">
                <a className="link flex-none first-letter:uppercase" href={refHref(trace, project)} onClick={onLinkClick}>
                  {what}
                </a>
                <span className="text-muted truncate font-mono text-[11px]">{trace.traceId}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </Drawer>
  )
}

function StatementSql({ id, statement: s, project }: { id: string; statement: DbStatement | null; project: string }) {
  if (!id.startsWith('name-')) return <StoredSql hash={id} project={project} carrier={s?.traces.slowest} />
  if (!s) return null
  // a span whose attributes can't be read doesn't say its system either
  return <Empty>{s.system ? 'Its spans carry no SQL, so they are grouped by their name.' : 'The SQL was too long to read when these spans were stored, so they are grouped by their name.'}</Empty>
}

function Numbers({ s, total, every }: { s: DbStatement; total: number; every: boolean }) {
  const entries: [string, string | null][] = [
    ['total time', `${formatDuration(s.totalNs)}${total > 0 ? `, ${formatPercent(s.totalNs / total)} of ${every ? 'its project’s ' : ''}database time` : ''}`],
    ['calls', formatCount(s.calls)],
    ['p50', percentile(s, s.p50Ns)],
    ['p95', percentile(s, s.p95Ns)],
    ['max', formatDuration(s.maxNs)],
    ['slow calls', s.slow.calls ? `${formatCount(s.slow.calls)}: ${formatCount(s.slow.first)} first in their trace, ${formatCount(s.slow.alone)} alone in it` : '0'],
    ['errors', s.errors ? `${formatCount(s.errors)} (${formatPercent(s.errors / s.calls)})` : '0'],
    ['rows per call', s.rows && `${formatCount(Math.round(s.rows.avg))} on average, at most ${formatCount(s.rows.max)}`],
    ['calls per trace', `${percentileCount(s)} at p95, at most ${formatCount(s.perTrace.max)}, in ${formatCount(s.perTrace.traces)} traces`],
    ['services', s.services.join(', ') || null],
    ['id', s.id],
  ]
  return (
    <Section title="Numbers">
      <KeyValues entries={entries.filter(([, v]) => v !== null)} />
      {s.approximate && <p className="text-muted px-3 pbs-1 text-[12px]">~ {APPROXIMATE.toLowerCase()}.</p>}
    </Section>
  )
}
