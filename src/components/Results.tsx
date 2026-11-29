import { useState, type ReactNode } from 'react'
import { seriesVar, severityTone, statusTone } from '../../shared/colors'
import { addableColumns, ATTRS, attrSummary, cellValue, columnLabel, DEFAULT_COLUMNS, isDefaultColumns, moveColumn, visibleColumns, type TableSignal } from '../../shared/columns'
import { formatDuration, formatTime, toMs } from '../../shared/format'
import { COLUMNS } from '../../shared/query/ast'
import { fieldOptions } from '../../shared/query/fields'
import { Popover } from './Popover'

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
  tools,
}: {
  follow?: boolean
  /** a control in a narrow trailing header cell (the column editor) */
  tools?: ReactNode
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
          {tools && (
            <th scope="col" className="w-8 px-1 text-end">
              {tools}
            </th>
          )}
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
            {tools && <td />}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const time = (r: Row) => <span className="text-muted font-mono whitespace-nowrap">{formatTime(toMs(r.ts), { date: false })}</span>

export type Column = { key: string; label: string; className?: string; cell(r: Row): ReactNode }

/** What a span name like `GET` leaves out: its route, else its URL path (when the name doesn't already say it). */
export function spanTarget(r: Row): string | null {
  const a = (r.attributes && typeof r.attributes === 'object' ? r.attributes : {}) as Record<string, unknown>
  const t = r.http_route ?? a['url.path'] ?? a['url.full'] ?? a['http.target'] ?? null
  return t == null || String(r.name ?? '').includes(String(t)) ? null : String(t)
}

const text = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v))

/**
 * Table columns for a list of column ids (`shared/columns.ts`). Widths: fixed for the short columns, the message (or
 * span name) takes what's left, with a floor so a narrow window scrolls rather than squeezing it away.
 * `errorTraces`: trace ids known to hold an ERROR span (the Traces list marks them even when the root is OK).
 */
export function tableColumns(signal: TableSignal, ids: readonly string[], ctx: { color(s: unknown): number | undefined; maxNs?: number; errorTraces?: ReadonlySet<string> }): Column[] {
  const { color, maxNs = 0, errorTraces } = ctx
  const flex = ids.find((id) => id === 'body' || id === 'name') ?? (ids.includes(ATTRS) ? ATTRS : null)
  const grow = 'max-w-0 w-full min-w-60'
  const skip = new Set(ids.filter((id) => id.startsWith('attr.')).map((id) => id.slice(5)))
  const routeShown = ids.includes('http_route')
  const col = (id: string): Column => {
    const label = columnLabel(signal, id)
    switch (id) {
      case 'ts':
        return { key: id, label, className: 'w-28', cell: time }
      case 'severity':
        return { key: id, label, className: 'w-20', cell: (r) => <Severity value={r.severity} /> }
      case 'service':
        return { key: id, label, className: 'w-36 max-w-36', cell: (r) => <Service name={r.service} step={color(r.service)} /> }
      case 'http_method':
        return { key: id, label, className: 'w-16', cell: (r) => <span className="font-mono text-[12px]">{text(r.http_method)}</span> }
      case 'http_route':
        return { key: id, label, className: 'w-44 max-w-44', cell: (r) => <span className="block truncate font-mono text-[12px]" title={text(r.http_route) || undefined}>{text(r.http_route)}</span> }
      case 'http_status':
        return { key: id, label, className: 'w-14 text-end', cell: (r) => <span className={`font-mono ${Number(r.http_status) >= 500 ? 'tone-error' : ''}`}>{text(r.http_status)}</span> }
      case 'body':
        return { key: id, label, className: flex === id ? grow : 'w-80 max-w-80', cell: (r) => <span className="block truncate font-mono text-[12px]">{text(r.body ?? r.event_name)}</span> }
      case 'name':
        return {
          key: id,
          label,
          className: flex === id ? grow : 'w-60 max-w-60',
          cell: (r) => {
            // the route has its own column when shown and filled
            const target = routeShown && r.http_route != null ? null : spanTarget(r)
            return (
              <span className="block truncate font-mono text-[12px]">
                {text(r.name)}
                {target && <span className="text-muted"> {target}</span>}
              </span>
            )
          },
        }
      case 'duration_ns':
        return {
          key: id,
          label,
          className: maxNs > 0 ? 'w-44' : 'w-20 text-end',
          cell: (r) => (
            <span className="flex items-center gap-2">
              <span className="font-mono w-16 shrink-0 text-end">{formatDuration(Number(r.duration_ns))}</span>
              {maxNs > 0 && (
                <span className="duration-track" aria-hidden>
                  <span style={{ inlineSize: `${Math.max(2, (Number(r.duration_ns) / maxNs) * 100)}%`, background: color(r.service) ? seriesVar(color(r.service)!) : 'var(--text-muted)' }} />
                </span>
              )}
            </span>
          ),
        }
      case 'status':
        return {
          key: id,
          label,
          className: errorTraces ? 'w-20' : 'w-16',
          cell: (r) =>
            r.status !== 'ERROR' && errorTraces?.has(String(r.trace_id)) ? (
              <span className="tone-error flex items-center gap-1 font-mono text-[11px] font-semibold whitespace-nowrap" title="The root is OK, but a span in this trace failed">
                <span aria-hidden>●</span> errors<span className="sr-only"> in this trace</span>
              </span>
            ) : (
              <Status value={r.status} />
            ),
        }
      case ATTRS:
        return {
          key: id,
          label,
          className: flex === id ? grow : 'w-72 max-w-72',
          cell: (r) => {
            const s = attrSummary(r, { skip })
            return (
              <span className="text-muted block truncate font-mono text-[11px]" title={s || undefined}>
                {s}
              </span>
            )
          },
        }
      default: {
        const numeric = !id.includes('.') && COLUMNS[signal][id] === 'number'
        return {
          key: id,
          label,
          className: `w-32 max-w-48 ${numeric ? 'text-end' : ''}`,
          cell: (r) => {
            const v = text(cellValue(r, id))
            return (
              <span className="block truncate font-mono text-[12px]" title={v.length > 20 ? v : undefined}>
                {v}
              </span>
            )
          },
        }
      }
    }
  }
  return ids.map(col)
}

/** The columns to draw for these rows: empty default columns step aside. */
export const shownColumns = (signal: TableSignal, ids: readonly string[], rows: readonly Row[], ctx: Parameters<typeof tableColumns>[2]) =>
  tableColumns(signal, visibleColumns(ids, rows), ctx)

export const logColumns = (color: (s: unknown) => number | undefined) => tableColumns('logs', DEFAULT_COLUMNS.logs.filter((c) => c !== ATTRS && !c.startsWith('http_')), { color })

/** The Traces list's fixed columns. */
export const spanColumns = (color: (s: unknown) => number | undefined, maxNs = 0, errorTraces?: ReadonlySet<string>) =>
  tableColumns('spans', ['ts', 'service', 'name', 'http_status', 'duration_ns', 'status'], { color, maxNs, errorTraces })

/** Add, remove and reorder the table's columns; Reset goes back to the defaults. */
export function ColumnEditor({ signal, cols, rows, onChange }: { signal: TableSignal; cols: readonly string[]; rows: readonly Row[]; onChange(cols: string[]): void }) {
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState('')
  const options = open ? addableColumns(signal, fieldOptions(signal, rows), cols) : []
  const name = (id: string) => (columnLabel(signal, id) === id ? id : `${columnLabel(signal, id)} (${id === ATTRS ? 'attributes' : id})`)
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      label="Columns"
      align="end"
      className="w-80 text-start font-normal normal-case"
      trigger={(p) => (
        <button type="button" className="btn btn-ghost btn-xs px-1" aria-label="Edit columns" title="Edit columns" onClick={() => setOpen(!open)} {...p}>
          <svg aria-hidden width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M2 3h12v10H2zM6 3v10M10 3v10" />
          </svg>
        </button>
      )}
    >
      <div className="flex flex-col gap-2 text-[12px]">
        <ol className="flex max-h-72 flex-col gap-0.5 overflow-auto" aria-label="Columns shown">
          {cols.map((id, i) => (
            <li key={id} className="flex items-center gap-1">
              <span className="min-w-0 flex-1 truncate font-mono" title={id}>
                {name(id)}
              </span>
              <button type="button" className="btn btn-ghost btn-xs px-1" aria-label={`Move ${columnLabel(signal, id)} up`} disabled={i === 0} onClick={() => onChange(moveColumn(cols, i, -1))}>
                ↑
              </button>
              <button type="button" className="btn btn-ghost btn-xs px-1" aria-label={`Move ${columnLabel(signal, id)} down`} disabled={i === cols.length - 1} onClick={() => onChange(moveColumn(cols, i, 1))}>
                ↓
              </button>
              <button type="button" className="btn btn-ghost btn-xs px-1" aria-label={`Remove ${columnLabel(signal, id)}`} disabled={cols.length === 1} onClick={() => onChange(cols.filter((c) => c !== id))}>
                ×
              </button>
            </li>
          ))}
        </ol>
        <form
          className="flex gap-1"
          onSubmit={(e) => {
            e.preventDefault()
            if (adding) onChange([...cols, adding])
            setAdding('')
          }}
        >
          <label className="min-w-0 flex-1">
            <span className="sr-only">Column to add</span>
            <select className="select select-sm w-full font-mono" value={adding} onChange={(e) => setAdding(e.target.value)}>
              <option value="">Add a column…</option>
              {options.map((o) => (
                <option key={o} value={o}>
                  {name(o)}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="btn btn-sm" disabled={!adding}>
            Add
          </button>
        </form>
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted">Empty default columns hide themselves.</span>
          <button type="button" className="btn btn-ghost btn-xs" disabled={isDefaultColumns(signal, cols)} onClick={() => onChange([...DEFAULT_COLUMNS[signal]])}>
            Reset to defaults
          </button>
        </div>
      </div>
    </Popover>
  )
}
