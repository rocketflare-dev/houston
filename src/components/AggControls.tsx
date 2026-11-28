import { useId, useState } from 'react'
import { AGG_FNS, NUMERIC_AGGS, type AggFn, type Signal } from '../../shared/query/ast'
import { aggFields, fieldKind, fieldOptions } from '../../shared/query/fields'

const FN_LABEL: Record<AggFn, string> = {
  count: 'count',
  count_distinct: 'count distinct',
  avg: 'avg',
  min: 'min',
  max: 'max',
  sum: 'sum',
  p50: 'p50',
  p90: 'p90',
  p95: 'p95',
  p99: 'p99',
  error_ratio: 'error rate',
}

/** A field box with the signal's fields as suggestions; commits on Enter or blur when it's a valid field. */
function FieldInput({ signal, value, options, onCommit, label, placeholder }: { signal: Signal; value: string; options: string[]; onCommit(v: string): void; label: string; placeholder?: string }) {
  const id = useId()
  const [text, setText] = useState(value)
  const [prev, setPrev] = useState(value)
  if (value !== prev) {
    setPrev(value)
    setText(value)
  }
  const bad = !!text && !fieldKind(signal, text)
  const commit = () => {
    if (text === value) return
    if (!text || !bad) onCommit(text)
  }
  return (
    <label className="flex items-center gap-1">
      <span className="sr-only">{label}</span>
      <input
        className="input input-sm w-44 font-mono"
        list={id}
        value={text}
        placeholder={placeholder}
        aria-invalid={bad}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setText(e.target.value.trim())}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
          }
        }}
      />
      <datalist id={id}>
        {options.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
    </label>
  )
}

/** Aggregate: function, its field, and up to three group-by fields. */
export function AggControls({
  signal,
  agg,
  groupBy,
  rows,
  onChange,
  maxGroups = 3,
  byLabel = 'by',
}: {
  maxGroups?: number
  byLabel?: string
  signal: Signal
  agg: { fn: AggFn; field?: string }
  groupBy: string[]
  rows: readonly Record<string, unknown>[]
  onChange(agg: { fn: AggFn; field?: string }, groupBy: string[]): void
}) {
  const needsField = agg.fn !== 'count' && agg.fn !== 'error_ratio'
  const numeric = NUMERIC_AGGS.includes(agg.fn)
  const groupOptions = fieldOptions(signal, rows).filter((f) => fieldKind(signal, f) !== 'timestamp')
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-base-300 bg-base-100 px-3 py-2" role="group" aria-label="Aggregate">
      <label className="flex items-center gap-1.5">
        <span className="text-muted">Show</span>
        <select
          className="select select-sm w-32"
          value={agg.fn}
          onChange={(e) => {
            const fn = e.target.value as AggFn
            const nf = fn !== 'count' && fn !== 'error_ratio'
            const field = nf ? (agg.field && (NUMERIC_AGGS.includes(fn) ? ['number', 'json'].includes(fieldKind(signal, agg.field) ?? '') : true) ? agg.field : NUMERIC_AGGS.includes(fn) ? (signal === 'spans' ? 'duration_ns' : 'http_status') : 'service') : undefined
            onChange(field ? { fn, field } : { fn }, groupBy)
          }}
        >
          {AGG_FNS.map((f) => (
            <option key={f} value={f}>
              {FN_LABEL[f]}
            </option>
          ))}
        </select>
      </label>
      {needsField && (
        <>
          <span className="text-muted">of</span>
          <FieldInput signal={signal} label="Aggregate field" value={agg.field ?? ''} options={aggFields(signal, rows, numeric)} onCommit={(f) => f && onChange({ fn: agg.fn, field: f }, groupBy)} />
        </>
      )}
      <span className="text-muted ms-2">{byLabel}</span>
      {groupBy.map((g, i) => (
        <span key={i} className="flex items-center">
          <FieldInput signal={signal} label={`Group by ${i + 1}`} value={g} options={groupOptions} onCommit={(f) => onChange(agg, f ? groupBy.map((x, j) => (j === i ? f : x)) : groupBy.filter((_, j) => j !== i))} />
          <button type="button" className="btn btn-ghost btn-xs" aria-label={`Remove group by ${g}`} onClick={() => onChange(agg, groupBy.filter((_, j) => j !== i))}>
            ×
          </button>
        </span>
      ))}
      {groupBy.length < maxGroups && <FieldInput key={groupBy.length} signal={signal} label="Add a group by field" value="" placeholder={groupBy.length ? '+ field' : maxGroups === 1 ? 'optional: service, attr.…' : 'service, attr.…'} options={groupOptions} onCommit={(f) => f && onChange(agg, [...groupBy, f])} />}
    </div>
  )
}

export const aggLabel = (agg: { fn: AggFn; field?: string }) => (agg.field ? `${FN_LABEL[agg.fn]}(${agg.field})` : FN_LABEL[agg.fn])
