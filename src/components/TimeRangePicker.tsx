import { useState } from 'react'
import { durationMs, MAX_WINDOW_MS, type TimeRange } from '../../shared/query/ast'
import { formatTime, fromLocalInput, toLocalInput } from '../../shared/format'
import { Popover } from './Popover'

export const PRESETS = [
  { last: '5m', label: 'Last 5 minutes' },
  { last: '15m', label: 'Last 15 minutes' },
  { last: '1h', label: 'Last hour' },
  { last: '3h', label: 'Last 3 hours' },
  { last: '6h', label: 'Last 6 hours' },
  { last: '24h', label: 'Last 24 hours' },
  { last: '7d', label: 'Last 7 days' },
]

export function rangeLabel(r: TimeRange): string {
  if ('last' in r) return PRESETS.find((p) => p.last === r.last)?.label ?? `Last ${r.last}`
  const sameDay = new Date(r.from).toDateString() === new Date(r.to).toDateString()
  return `${formatTime(r.from, { date: true, millis: false })} – ${formatTime(r.to, { date: !sameDay, millis: false })}`
}

/** Relative presets, or an absolute from/to in local time. `disabled` (the reason) shows the range, inert. */
export function TimeRangePicker({ value, onChange, disabled }: { value: TimeRange; onChange(r: TimeRange): void; disabled?: string }) {
  const [open, setOpen] = useState(false)
  const now = Date.now()
  const cur = 'last' in value ? { from: now - durationMs(value.last), to: now } : value
  const [from, setFrom] = useState(toLocalInput(cur.from))
  const [to, setTo] = useState(toLocalInput(cur.to))
  const f = fromLocalInput(from)
  const t = fromLocalInput(to)
  const err = !Number.isFinite(f) || !Number.isFinite(t) ? 'Enter both times.' : t <= f ? 'The end must be after the start.' : t - f > MAX_WINDOW_MS ? 'At most 30 days.' : null

  const toggle = () => {
    if (!open) {
      const n = Date.now()
      const c = 'last' in value ? { from: n - durationMs(value.last), to: n } : value
      setFrom(toLocalInput(c.from))
      setTo(toLocalInput(c.to))
    }
    setOpen(!open)
  }
  if (disabled)
    return (
      <button type="button" className="btn btn-sm font-normal" disabled title={disabled} aria-label={`Time range: ${disabled}`}>
        <span className="text-muted">Time</span>
        <span>{rangeLabel(value)}</span>
      </button>
    )
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      label="Time range"
      align="end"
      trigger={(p) => (
        <button type="button" className="btn btn-sm font-normal" onClick={toggle} {...p}>
          <span className="text-muted">Time</span>
          <span className={'from' in value ? 'font-mono' : ''}>{rangeLabel(value)}</span>
        </button>
      )}
    >
      <div className="flex gap-3">
        <ul className="flex w-36 flex-col gap-0.5" aria-label="Relative">
          {PRESETS.map((p) => (
            <li key={p.last}>
              <button
                type="button"
                className={`btn btn-ghost btn-xs w-full justify-start font-normal`}
                aria-pressed={'last' in value && value.last === p.last}
                onClick={() => {
                  onChange({ last: p.last })
                  setOpen(false)
                }}
              >
                {p.label}
              </button>
            </li>
          ))}
        </ul>
        <form
          className="flex flex-col gap-2 border-s border-base-300 ps-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (err) return
            onChange({ from: f, to: t })
            setOpen(false)
          }}
        >
          <span className="text-muted text-[11px] font-medium uppercase tracking-wide">Absolute (local time)</span>
          <label className="flex flex-col gap-1">
            <span>From</span>
            <input type="datetime-local" step={1} className="input input-sm font-mono" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span>To</span>
            <input type="datetime-local" step={1} className="input input-sm font-mono" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          {err && (from || to) && <p className="text-error text-[12px]">{err}</p>}
          <button type="submit" className="btn btn-primary btn-xs self-start" disabled={!!err}>
            Apply
          </button>
        </form>
      </div>
    </Popover>
  )
}
