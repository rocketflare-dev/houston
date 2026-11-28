import { forwardRef, useId, useState } from 'react'
import type { Filter, Op, Signal } from '../../shared/query/ast'
import { fieldKind, fieldOptions, opsFor } from '../../shared/query/fields'
import { OP_LABEL, parseValueInput, valueText } from '../../shared/query/url'
import { formatCount } from '../../shared/format'
import { useFacets } from '../lib/facets'
import { Popover } from './Popover'

export function filterLabel(f: Filter): { field: string; op: string; value: string } {
  if (f.op === 'exists') return { field: f.field, op: f.value === false ? 'is absent' : 'exists', value: '' }
  return { field: f.field, op: OP_LABEL[f.op], value: Array.isArray(f.value) ? f.value.map((v) => JSON.stringify(v)).join(', ') : JSON.stringify(f.value) }
}

type Ctx = { project: string | null; signal: Signal; facetWindow: string; rows: readonly Record<string, unknown>[] }

/** The chips (click to edit, × to remove), an "Add filter" button and the free-text search box. */
export const FilterBar = forwardRef<
  HTMLInputElement,
  Ctx & { filters: Filter[]; onFilters(f: Filter[]): void; search: string; onSearch(s: string): void; searchLabel: string; slashHint?: boolean }
>(function FilterBar({ filters, onFilters, search, onSearch, searchLabel, slashHint = true, ...ctx }, ref) {
  const [editing, setEditing] = useState<number | 'new' | null>(null)
  const [text, setText] = useState(search)
  const [prev, setPrev] = useState(search)
  if (search !== prev) {
    setPrev(search)
    setText(search)
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-base-300 bg-base-100 px-3 py-2">
      <form
        role="search"
        className="w-72"
        onSubmit={(e) => {
          e.preventDefault()
          onSearch(text.trim())
        }}
      >
        <label className="input input-sm w-full">
          <span className="sr-only">{searchLabel}</span>
          <svg aria-hidden width="12" height="12" viewBox="0 0 16 16" className="text-muted shrink-0">
            <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.6" />
          </svg>
          <input ref={ref} type="search" placeholder={slashHint ? `${searchLabel}  ( / )` : searchLabel} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => text.trim() !== search && onSearch(text.trim())} maxLength={256} />
        </label>
      </form>
      <ul className="contents" aria-label="Filters">
        {filters.map((f, i) => {
          const l = filterLabel(f)
          return (
            <li key={`${f.field}|${f.op}|${i}`}>
              <Popover
                open={editing === i}
                onClose={() => setEditing(null)}
                label="Edit filter"
                trigger={(p) => (
                  <span className="chip">
                    <button type="button" onClick={() => setEditing(editing === i ? null : i)} title={`${l.field} ${l.op} ${l.value}`} {...p}>
                      <span>{l.field}</span>
                      <span className="chip-op">{l.op}</span>
                      {l.value && <span className="truncate">{l.value}</span>}
                    </button>
                    <button type="button" aria-label={`Remove filter ${l.field} ${l.op} ${l.value}`} onClick={() => onFilters(filters.filter((_, j) => j !== i))}>
                      ×
                    </button>
                  </span>
                )}
              >
                <FilterEditor
                  {...ctx}
                  initial={f}
                  onSave={(nf) => {
                    onFilters(filters.map((x, j) => (j === i ? nf : x)))
                    setEditing(null)
                  }}
                  onCancel={() => setEditing(null)}
                />
              </Popover>
            </li>
          )
        })}
      </ul>
      <Popover
        open={editing === 'new'}
        onClose={() => setEditing(null)}
        label="Add filter"
        trigger={(p) => (
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setEditing(editing === 'new' ? null : 'new')} {...p}>
            + Filter
          </button>
        )}
      >
        <FilterEditor
          {...ctx}
          onSave={(nf) => {
            onFilters([...filters, nf])
            setEditing(null)
          }}
          onCancel={() => setEditing(null)}
        />
      </Popover>
      {filters.length > 0 && (
        <button type="button" className="btn btn-ghost btn-xs text-muted" onClick={() => onFilters([])}>
          Clear
        </button>
      )}
    </div>
  )
})

/** Field (whitelist + attribute keys on screen), op (what the field takes), value (with the field's top values). */
export function FilterEditor({ project, signal, facetWindow, rows, initial, onSave, onCancel }: Ctx & { initial?: Filter; onSave(f: Filter): void; onCancel(): void }) {
  const id = useId()
  const [field, setField] = useState(initial?.field ?? '')
  const kind = fieldKind(signal, field)
  const ops = opsFor(kind)
  const [op, setOp] = useState<Op>(initial?.op ?? 'eq')
  const effOp: Op = ops.includes(op) ? op : (ops[0] ?? 'eq')
  const [value, setValue] = useState(initial ? (initial.op === 'exists' ? String(initial.value !== false) : valueText(initial.value)) : '')
  const facets = useFacets(project, signal, kind && kind !== 'timestamp' ? field : null, facetWindow)
  const parsed = kind ? parseValueInput(effOp === 'exists' ? value || 'true' : value, kind, effOp) : null
  const fieldErr = field && !kind ? 'Not a field: use a column, attr.<key> or res.<key>.' : null
  const valueErr = kind && effOp !== 'exists' && value && parsed === null ? (kind === 'number' ? 'A number.' : kind === 'timestamp' ? 'An RFC3339 time with Z.' : 'Not a valid value.') : null
  const ok = !!kind && parsed !== null
  return (
    <form
      className="flex w-80 flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (!ok) return
        onSave({ field, op: effOp, ...(parsed !== undefined && { value: parsed }) })
      }}
    >
      <label className="flex flex-col gap-1">
        <span>Field</span>
        <input className="input input-sm font-mono" list={`${id}-fields`} value={field} onChange={(e) => setField(e.target.value.trim())} placeholder="service, attr.user.id…" autoComplete="off" spellCheck={false} aria-invalid={!!fieldErr} />
        <datalist id={`${id}-fields`}>
          {fieldOptions(signal, rows).map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </label>
      {fieldErr && <p className="text-error text-[12px]">{fieldErr}</p>}
      <label className="flex flex-col gap-1">
        <span>Operator</span>
        <select className="select select-sm" value={effOp} onChange={(e) => setOp(e.target.value as Op)} disabled={!kind}>
          {ops.map((o) => (
            <option key={o} value={o}>
              {o === 'exists' ? 'exists / is absent' : OP_LABEL[o]}
            </option>
          ))}
        </select>
      </label>
      {effOp === 'exists' ? (
        <label className="flex flex-col gap-1">
          <span>Value</span>
          <select className="select select-sm" value={value === 'false' ? 'false' : 'true'} onChange={(e) => setValue(e.target.value)}>
            <option value="true">exists</option>
            <option value="false">is absent</option>
          </select>
        </label>
      ) : (
        <label className="flex flex-col gap-1">
          <span>
            Value{' '}
            {(effOp === 'in' || effOp === 'not_in') && <span className="text-muted">(comma separated)</span>}
            {kind === 'json' && <span className="text-muted">(quote to force a string: "42")</span>}
          </span>
          <input className="input input-sm font-mono" list={`${id}-values`} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck={false} aria-invalid={!!valueErr} />
          <datalist id={`${id}-values`}>
            {facets.map((v) => (
              <option key={String(v.value)} value={String(v.value)} label={`${formatCount(v.count)}`} />
            ))}
          </datalist>
        </label>
      )}
      {valueErr && <p className="text-error text-[12px]">{valueErr}</p>}
      <div className="flex gap-2">
        <button type="submit" className="btn btn-primary btn-xs" disabled={!ok}>
          {initial ? 'Update' : 'Add'}
        </button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}
