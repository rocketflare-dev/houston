import { useEffect, useRef, useState } from 'react'
import { askBody, MAX_QUESTION, proposalState, tailDrops, type AskPage } from '../../shared/ask'
import { parseField, resolveRange, type QueryInput } from '../../shared/query/ast'
import { facetWindow } from '../../shared/query/fields'
import type { ExplorerState } from '../../shared/query/url'
import { api, errorText, withProject } from '../lib/api'
import { AggControls } from './AggControls'
import { FilterBar } from './FilterBar'
import { TimeRangePicker } from './TimeRangePicker'

type Answer = { query: QueryInput; explanation?: string }
type Proposal = { st: ExplorerState; explanation?: string; edited: boolean; dropped: string[] }

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
export const ASK_SHORTCUT = MAC ? '⌘K' : 'Ctrl K'

/**
 * "Describe what you want to see": a question becomes a proposed query, shown as editable chips (signal, range,
 * filters, search, aggregate) until it's applied or discarded. Nothing runs until Apply.
 */
export function AskBar({ project, st, page = 'explorer', rows, onApply }: { project: string | null; st: ExplorerState; page?: AskPage; rows: readonly Record<string, unknown>[]; onApply(next: ExplorerState): void }) {
  const input = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState<AbortController | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [proposal, setProposal] = useState<Proposal | null>(null)

  // ⌘K / Ctrl K focuses the box from anywhere on the page
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      e.preventDefault()
      input.current?.focus()
      input.current?.select()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])
  useEffect(() => () => busy?.abort(), [busy])

  const submit = async () => {
    const question = text.trim()
    if (!question || !project) return
    busy?.abort()
    const ac = new AbortController()
    setBusy(ac)
    setError(null)
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      const r = await api<Answer>(withProject('/query/ask', project), { body: askBody(st, question, timeZone, page), signal: ac.signal })
      setProposal({ st: proposalState(r.query, project, page), explanation: r.explanation, edited: false, dropped: page === 'tail' ? tailDrops(r.query) : [] })
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return
      setProposal(null)
      setError(askErrorText(e))
    } finally {
      setBusy((b) => (b === ac ? null : b))
    }
  }

  const edit = (patch: Partial<ExplorerState>) => setProposal((p) => p && { ...p, st: { ...p.st, ...patch }, edited: true })
  const discard = () => {
    busy?.abort()
    setProposal(null)
    setError(null)
  }
  const apply = () => {
    if (!proposal) return
    onApply(proposal.st)
    setProposal(null)
    setText('')
  }

  const p = proposal?.st
  const range = p ? resolveRange(p.range, Date.now()) : null
  return (
    <div className="flex-none border-b border-base-300 bg-base-100" onKeyDown={(e) => e.key === 'Escape' && (proposal || error || busy) && (e.stopPropagation(), discard())}>
      <form
        className="flex items-center gap-2 px-3 pbs-2 pbe-2"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <label className="input input-sm flex-1">
          <span className="sr-only">Describe what you want to see</span>
          <svg aria-hidden width="12" height="12" viewBox="0 0 16 16" className="text-muted shrink-0">
            <path d="M2 4h12M2 8h8M2 12h10" stroke="currentColor" strokeWidth="1.6" fill="none" />
          </svg>
          <input
            ref={input}
            type="text"
            placeholder={page === 'tail' ? 'Describe what you want to watch, e.g. errors from checkout' : 'Describe what you want to see, e.g. p95 latency by route over the last 6 hours'}
            value={text}
            maxLength={MAX_QUESTION}
            onChange={(e) => setText(e.target.value)}
            autoComplete="off"
            disabled={!project}
          />
          <kbd className="kbd kbd-xs">{ASK_SHORTCUT}</kbd>
        </label>
        <button type="submit" className="btn btn-sm" disabled={!text.trim() || !project || !!busy}>
          {busy ? <span className="loading loading-spinner loading-xs" aria-label="Working it out" /> : 'Propose'}
        </button>
      </form>
      {error && (
        <p className="text-error flex items-center gap-2 px-3 pbe-2 text-[12px]" role="alert">
          {error}
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setError(null)}>
            Dismiss
          </button>
        </p>
      )}
      {p && range && (
        <section className="mx-3 mbe-2 rounded-panel border border-base-300 bg-base-200" aria-label="Proposed query">
          <div className="flex flex-wrap items-center gap-2 px-3 pbs-2">
            <span className="font-medium">Proposed</span>
            {proposal.explanation && (
              <span className="text-muted min-w-0 flex-1 truncate" title={proposal.explanation}>
                {proposal.explanation}
                {proposal.edited && ' (edited)'}
              </span>
            )}
            <span className="ms-auto flex gap-1.5">
              <button type="button" className="btn btn-primary btn-xs" onClick={apply}>
                Apply
              </button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={discard}>
                Discard
              </button>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 px-3 pbs-2">
            <div className="join" role="group" aria-label="Proposed signal">
              {(['logs', 'spans'] as const).map((s) => (
                <button key={s} type="button" className="btn btn-xs join-item" aria-pressed={p.signal === s} onClick={() => p.signal !== s && edit({ signal: s, filters: p.filters.filter((f) => !!parseField(s, f.field)), agg: undefined, groupBy: [] })}>
                  {s === 'logs' ? 'Logs' : 'Spans'}
                </button>
              ))}
            </div>
            {page === 'explorer' && <TimeRangePicker value={p.range} onChange={(r) => edit({ range: r })} />}
            {page === 'explorer' &&
              (p.agg ? (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => edit({ agg: undefined, groupBy: [] })}>
                  List events instead
                </button>
              ) : (
                <span className="text-muted text-[12px]">Events</span>
              ))}
            {proposal.dropped.length > 0 && <span className="text-muted text-[12px]">The tail shows events as they arrive, so {proposal.dropped.join(' and ')} {proposal.dropped.length > 1 ? 'are' : 'is'} left out.</span>}
          </div>
          <div className="[&>div]:border-0 [&>div]:bg-transparent">
            <FilterBar
              project={project}
              signal={p.signal}
              facetWindow={facetWindow(range.to - range.from)}
              rows={rows}
              filters={p.filters}
              onFilters={(filters) => edit({ filters })}
              search={p.search}
              onSearch={(search) => edit({ search })}
              searchLabel={p.signal === 'logs' ? 'Search messages' : 'Search span names'}
              slashHint={false}
            />
            {page === 'explorer' && p.agg && <AggControls signal={p.signal} agg={p.agg} groupBy={p.groupBy} rows={rows} onChange={(agg, groupBy) => edit({ agg, groupBy })} />}
          </div>
        </section>
      )}
    </div>
  )
}

function askErrorText(e: unknown): string {
  const code = (e as { code?: string })?.code
  const detail = (e as { detail?: string })?.detail
  if (code === 'unanswerable') return detail || "That couldn't be turned into a query. Try rephrasing it."
  if (code === 'rate_limited') return `That's a lot of questions in a minute. ${detail || 'Try again shortly.'}`
  if (code === 'model_unavailable') return 'Turning descriptions into queries isn’t available right now. Try again shortly, or use the filters.'
  if (code === 'model_unsupported') return 'Turning descriptions into queries isn’t set up correctly on this server.'
  if (code === 'invalid_question') return `Describe what you want in up to ${MAX_QUESTION} characters.`
  return errorText(e)
}
