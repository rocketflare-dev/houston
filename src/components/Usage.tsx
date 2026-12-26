// Parts of the pages that judge a project's work (Database, AI): the strip of totals, the choice of chart, the
// sortable column heads and the note about a range their APIs don't take.
import { formatBytes, formatMs } from '../../shared/format'
import type { QueryMeta } from '../../shared/query/responses'
import { nextSort, type SortState } from '../../shared/table-view'
import type { ProjectName } from '../../shared/types'
import { onLinkClick } from '../lib/router'
import type { ReactNode, SyntheticEvent } from 'react'
import { Notice } from './States'

/** `Stat`s in a row, with what the page's queries cost at the end. */
export function StatStrip({ children, loading, meta }: { children: ReactNode; loading: boolean; meta?: QueryMeta }) {
  return (
    <dl className="text-muted flex min-h-9 flex-none flex-wrap items-baseline gap-x-6 gap-y-0.5 border-b border-base-300 bg-base-200 px-3 py-1.5 text-[12px]">
      {children}
      {loading && <span className="loading loading-spinner loading-xs self-center" aria-label="Loading" />}
      {meta && (
        <div className="ms-auto">
          <dt className="sr-only">Cost of this page</dt>
          <dd>
            <span className="font-mono">{formatMs(meta.ms)}</span> · <span className="font-mono">{formatBytes(meta.bytesScanned)}</span> scanned
          </dd>
        </div>
      )}
    </dl>
  )
}

/** `note`: a few words after the number that say what it leaves out. */
export function Stat({ label, title, bad, note, children }: { label: string; title?: string; bad?: boolean; note?: string | null; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-1.5" title={title}>
      <dt>{label}</dt>
      <dd className={`font-mono text-[14px] font-semibold ${bad ? 'tone-error' : 'text-base-content'}`}>{children}</dd>
      {note && <dd>{note}</dd>}
    </div>
  )
}

/** One of a few, as joined buttons after their label. */
export function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { value: T; label: string; title?: string }[]; onChange(v: T): void }) {
  return (
    <div className="flex items-center gap-2" role="group" aria-label={label}>
      <span className="text-muted text-[12px]" aria-hidden>
        {label}
      </span>
      <div className="join">
        {options.map((o) => (
          <button key={o.value} type="button" className="btn btn-sm join-item" title={o.title} aria-pressed={value === o.value} onClick={() => onChange(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/** A column's header that sorts by it. `text`: a name, whose own order is A to Z and not largest first. */
export function SortHead<S extends string>({ by, view, onSort, text = false, title, children }: { by: S; view: SortState<S>; onSort(next: SortState<S>): void; text?: boolean; title?: string; children: ReactNode }) {
  const on = view.sort === by
  const up = text !== view.reverse
  return (
    <th scope="col" className={text ? '' : 'text-end'} aria-sort={on ? (up ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="sort-head" title={title} onClick={() => onSort(nextSort(view, by))}>
        {children}
        {on && <span aria-hidden>{up ? '▴' : '▾'}</span>}
      </button>
    </th>
  )
}

/** Whose a row is, on a page of every project: narrows the page to it (`href`), and leaves the row's own click alone. */
export function ProjectLink({ project, href, className = '' }: { project: ProjectName; href: string; className?: string }) {
  const stop = (e: SyntheticEvent) => e.stopPropagation()
  return (
    <a
      className={`link link-hover truncate ${className}`}
      href={href}
      title={`Only ${project.name}`}
      onClick={(e) => {
        stop(e)
        onLinkClick(e)
      }}
      onKeyDown={(e) => e.key === 'Enter' && stop(e)}
    >
      {project.name}
    </a>
  )
}

export const RangeCut = () => <Notice>The chosen time range is longer than 7 days, the most this page covers: it shows the last 7 days of it.</Notice>
