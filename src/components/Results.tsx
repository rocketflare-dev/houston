import type { ReactNode } from 'react'
import { seriesVar, severityTone, statusTone } from '../../shared/colors'
import { formatDuration, formatTime, toMs } from '../../shared/format'

export type Row = Record<string, unknown>

/** Row navigation: Up/Down move focus (and the selection, with `follow`), Enter/Space selects. */
function onRowKey(e: React.KeyboardEvent<HTMLTableRowElement>, select: () => void, follow: boolean) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    select()
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    const next = (e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null
    next?.focus()
    if (follow) next?.click()
  }
}

export function Service({ name, step }: { name: unknown; step?: number }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="swatch" style={{ background: step ? seriesVar(step) : 'var(--text-muted)' }} aria-hidden />
      <span className="truncate">{String(name ?? '')}</span>
    </span>
  )
}

export function Severity({ value }: { value: unknown }) {
  return <span className={`tone-${severityTone(value)} font-mono text-[11px] font-semibold`}>{String(value ?? '')}</span>
}

export function Status({ value }: { value: unknown }) {
  return <span className={`tone-${statusTone(value)} font-mono text-[11px] ${value === 'ERROR' ? 'font-semibold' : ''}`}>{String(value ?? '')}</span>
}

/** The dense results table: one clickable row per event. */
export function ResultsTable({
  rows,
  columns,
  selected,
  onSelect,
  label,
  follow = true,
  rowKey,
}: {
  follow?: boolean
  /** a stable key per row (default: its index) */
  rowKey?: (r: Row, i: number) => React.Key
  rows: Row[]
  columns: { key: string; label: string; className?: string; cell(r: Row): ReactNode }[]
  selected: Row | null
  onSelect(r: Row): void
  label: string
}) {
  return (
    <table className="table-dense" aria-label={label}>
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.key} scope="col" className={c.className}>
              {c.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={rowKey ? rowKey(r, i) : i} className="row-select" tabIndex={0} aria-selected={r === selected} onClick={() => onSelect(r)} onKeyDown={(e) => onRowKey(e, () => onSelect(r), follow)}>
            {columns.map((c) => (
              <td key={c.key} className={c.className}>
                {c.cell(r)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const time = (r: Row) => <span className="text-muted font-mono whitespace-nowrap">{formatTime(toMs(r.ts), { date: false })}</span>

export const logColumns = (color: (s: unknown) => number | undefined) => [
  { key: 'ts', label: 'Time', className: 'w-28', cell: time },
  { key: 'severity', label: 'Severity', className: 'w-20', cell: (r: Row) => <Severity value={r.severity} /> },
  { key: 'service', label: 'Service', className: 'w-40 max-w-40', cell: (r: Row) => <Service name={r.service} step={color(r.service)} /> },
  { key: 'body', label: 'Message', className: 'max-w-0 w-full', cell: (r: Row) => <span className="block truncate font-mono text-[12px]">{String(r.body ?? r.event_name ?? '')}</span> },
]

/** What a span name like `GET` leaves out: its route, else its URL path (when the name doesn't already say it). */
export function spanTarget(r: Row): string | null {
  const a = (r.attributes && typeof r.attributes === 'object' ? r.attributes : {}) as Record<string, unknown>
  const t = r.http_route ?? a['url.path'] ?? a['url.full'] ?? a['http.target'] ?? null
  return t == null || String(r.name ?? '').includes(String(t)) ? null : String(t)
}

/** `errorTraces`: trace ids known to hold an ERROR span (the Traces list marks them even when the root is OK). */
export const spanColumns = (color: (s: unknown) => number | undefined, maxNs = 0, errorTraces?: ReadonlySet<string>) => [
  { key: 'ts', label: 'Time', className: 'w-28', cell: time },
  { key: 'service', label: 'Service', className: 'w-40 max-w-40', cell: (r: Row) => <Service name={r.service} step={color(r.service)} /> },
  {
    key: 'name',
    label: 'Name',
    className: 'max-w-0 w-full',
    cell: (r: Row) => (
      <span className="block truncate font-mono text-[12px]">
        {String(r.name ?? '')}
        {spanTarget(r) && <span className="text-muted"> {spanTarget(r)}</span>}
      </span>
    ),
  },
  { key: 'http_status', label: 'HTTP', className: 'w-14 text-end', cell: (r: Row) => <span className={`font-mono ${Number(r.http_status) >= 500 ? 'tone-error' : ''}`}>{r.http_status == null ? '' : String(r.http_status)}</span> },
  {
    key: 'duration',
    label: 'Duration',
    className: 'w-44',
    cell: (r: Row) => (
      <span className="flex items-center gap-2">
        <span className="font-mono w-16 shrink-0 text-end">{formatDuration(Number(r.duration_ns))}</span>
        {maxNs > 0 && (
          <span className="duration-track" aria-hidden>
            <span style={{ inlineSize: `${Math.max(2, (Number(r.duration_ns) / maxNs) * 100)}%`, background: color(r.service) ? seriesVar(color(r.service)!) : 'var(--text-muted)' }} />
          </span>
        )}
      </span>
    ),
  },
  {
    key: 'status',
    label: 'Status',
    className: errorTraces ? 'w-20' : 'w-16',
    cell: (r: Row) =>
      r.status !== 'ERROR' && errorTraces?.has(String(r.trace_id)) ? (
        <span className="tone-error flex items-center gap-1 font-mono text-[11px] font-semibold whitespace-nowrap" title="The root is OK, but a span in this trace failed">
          <span aria-hidden>●</span> errors<span className="sr-only"> in this trace</span>
        </span>
      ) : (
        <Status value={r.status} />
      ),
  },
]
