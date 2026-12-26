import { useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { seriesVar, severityTone, statusTone } from '../../shared/colors'
import { addableColumns, ATTRS, attrSummary, cellValue, clampWidth, columnLabel, DEFAULT_COLUMNS, DOMAIN, MAX_WIDTH, MIN_WIDTH, moveColumn, PATH, shownKeys, visibleColumns, type TableSignal } from '../../shared/columns'
import { formatDuration, formatTime, toMs } from '../../shared/format'
import { COLUMNS } from '../../shared/query/ast'
import { fieldOptions } from '../../shared/query/fields'
import { spanCategory, spanTarget } from '../../shared/span-types'
import { Popover } from './Popover'
import { SpanTypeIcon } from './SpanType'

export type Row = Record<string, unknown>

/** Row navigation: Up/Down move focus (and the selection, with `follow`), Enter/Space selects. */
export function onRowKey(e: React.KeyboardEvent<HTMLTableRowElement>, select: () => void, follow: boolean) {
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

/** Dragged widths (px by column key) and where to save them; null puts a column back to its own sizing. */
export type Sizing = { widths: Readonly<Record<string, number>>; onResize(key: string, px: number | null): void }

/** The handle on a header cell's right edge: drag, or ←/→ when focused; a double click puts the width back. */
function ResizeHandle({ label, width, onStart, onMove, onEnd }: { label: string; width?: number; onStart(px: number): void; onMove(px: number): void; onEnd(px: number | null): void }) {
  const drag = useRef<{ x: number; from: number; px: number } | null>(null)
  const measure = (el: Element) => el.closest('th')!.getBoundingClientRect().width
  const finish = () => {
    const d = drag.current
    drag.current = null
    if (d) onEnd(d.px === d.from ? (width ?? null) : d.px)
  }
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${label}`}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      className="col-resize"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const from = clampWidth(measure(e.currentTarget))
        drag.current = { x: e.clientX, from, px: from }
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d) return
        const px = clampWidth(d.from + e.clientX - d.x)
        if (px === d.px) return
        if (d.px === d.from) onStart(px)
        d.px = px
        onMove(px)
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onDoubleClick={() => onEnd(null)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        onEnd(clampWidth((width ?? measure(e.currentTarget)) + (e.key === 'ArrowRight' ? 16 : -16)))
      }}
    />
  )
}

/** The CSS variable holding a column's width while it is sized. */
const widthVar = (key: string) => '--w-' + key.replace(/[^a-zA-Z0-9_]/g, (c) => '-' + c.charCodeAt(0))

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
  sizing,
}: {
  follow?: boolean
  /** a control in a narrow trailing header cell (the column editor) */
  tools?: ReactNode
  /** resizable columns; needs `tools`, whose column takes the slack once the wide one has a set width */
  sizing?: Sizing
  /** a stable key per row (default: its index) */
  rowKey?: (r: Row, i: number) => React.Key
  rows: Row[]
  columns: Column[]
  selected: Row | null
  onSelect(r: Row): void
  label: string
}) {
  const table = useRef<HTMLTableElement>(null)
  // a drag writes the variable straight to the table: no render per move, however many rows
  const [dragging, setDragging] = useState<{ key: string; px: number } | null>(null)
  const widths: Record<string, number> = { ...sizing?.widths, ...(dragging && { [dragging.key]: dragging.px }) }
  const vars = Object.fromEntries(columns.filter((c) => widths[c.key]).map((c) => [widthVar(c.key), `${widths[c.key]}px`])) as CSSProperties
  const sized = (c: Column) => {
    if (!widths[c.key]) return { className: c.className }
    const w = `var(${widthVar(c.key)})`
    return { className: `${c.className ?? ''} overflow-hidden text-ellipsis`, style: { width: w, minWidth: w, maxWidth: w } }
  }
  const slack = sizing && !columns.some((c) => c.grow && !widths[c.key])
  return (
    <table ref={table} className="table-dense" aria-label={label} style={vars}>
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.key} scope="col" {...sized(c)}>
              {c.label}
              {sizing && (
                <ResizeHandle
                  label={c.label}
                  width={widths[c.key]}
                  onStart={(px) => setDragging({ key: c.key, px })}
                  onMove={(px) => table.current?.style.setProperty(widthVar(c.key), `${px}px`)}
                  onEnd={(px) => {
                    setDragging(null)
                    sizing.onResize(c.key, px)
                  }}
                />
              )}
            </th>
          ))}
          {tools && (
            <th scope="col" className={`${slack ? 'w-full min-w-8' : 'w-8'} px-1 text-end`}>
              {tools}
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={rowKey ? rowKey(r, i) : i} className="row-select" tabIndex={0} aria-selected={r === selected} onClick={() => onSelect(r)} onKeyDown={(e) => onRowKey(e, () => onSelect(r), follow)}>
            {columns.map((c) => (
              <td key={c.key} {...sized(c)}>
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

/** `grow`: the column that takes the width the others leave. */
export type Column = { key: string; label: string; className?: string; grow?: boolean; cell(r: Row): ReactNode }

export { spanTarget }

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
  const skip = shownKeys(ids)
  const routeShown = ids.includes('http_route')
  const eventShown = ids.includes('event_name')
  const pathShown = ids.includes(PATH)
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
      case DOMAIN:
      case PATH:
        return { key: id, label, className: 'w-52 max-w-52', cell: (r) => <span className="block truncate font-mono text-[12px]" title={text(cellValue(r, id)) || undefined}>{text(cellValue(r, id))}</span> }
      case 'event_name':
        return { key: id, label, className: 'w-44 max-w-44', cell: (r) => <span className="block truncate font-mono text-[12px]" title={text(r.event_name) || undefined}>{text(r.event_name)}</span> }
      case 'http_status':
        return { key: id, label, className: 'w-14 text-end', cell: (r) => <span className={`font-mono ${Number(r.http_status) >= 500 ? 'tone-error' : ''}`}>{text(r.http_status)}</span> }
      case 'body':
        return { key: id, label, className: flex === id ? grow : 'w-80 max-w-80', cell: (r) => <span className="block truncate font-mono text-[12px]">{text(r.body ?? (eventShown ? '' : r.event_name))}</span> }
      case 'name':
        return {
          key: id,
          label,
          className: flex === id ? grow : 'w-60 max-w-60',
          cell: (r) => {
            // not repeated when the Route or Path column already shows it
            const full = spanTarget(r)
            const target = (routeShown && r.http_route != null) || (pathShown && full === cellValue(r, PATH)) ? null : full
            const name = (
              <span className="block min-w-0 truncate font-mono text-[12px]">
                {text(r.name)}
                {target && <span className="text-muted"> {target}</span>}
              </span>
            )
            return signal === 'spans' ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <SpanTypeIcon category={spanCategory(r)} />
                {name}
              </span>
            ) : (
              name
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
  return ids.map((id) => ({ ...col(id), grow: id === flex }))
}

/** The columns to draw for these rows: empty default columns step aside. */
export const shownColumns = (signal: TableSignal, ids: readonly string[], rows: readonly Row[], ctx: Parameters<typeof tableColumns>[2]) =>
  tableColumns(signal, visibleColumns(ids, rows), ctx)

export const logColumns = (color: (s: unknown) => number | undefined) => tableColumns('logs', DEFAULT_COLUMNS.logs.filter((c) => c !== ATTRS && !c.startsWith('http_')), { color })

/** Add, remove and reorder the table's columns; `onReset` (absent on the defaults) puts columns and widths back. */
export function ColumnEditor({ signal, cols, rows, onChange, onReset }: { signal: TableSignal; cols: readonly string[]; rows: readonly Row[]; onChange(cols: string[]): void; onReset?(): void }) {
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
          <button type="button" className="btn btn-ghost btn-xs" disabled={!onReset} onClick={onReset}>
            Reset
          </button>
        </div>
      </div>
    </Popover>
  )
}
