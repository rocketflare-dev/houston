import { useLayoutEffect, useRef, useState } from 'react'
import { localOffsetMs, niceTicks, seriesMax, stackTotals, timeTicks, zoomRange, type Buckets, type Series } from '../../shared/chart'
import { formatCount, formatTime } from '../../shared/format'
import { inBand } from '../../shared/freshness'

const M = { top: 6, right: 8, bottom: 16 }

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)))
    ro.observe(el)
    setW(Math.floor(el.getBoundingClientRect().width))
    return () => ro.disconnect()
  }, [])
  return [ref, w] as const
}

/**
 * Buckets over [from, to): stacked bars (counts) or one line per series (other aggregates). Drag across it to zoom
 * the range; hovering a bucket shows its values above the chart.
 */
export function TimeChart({
  buckets,
  from,
  to,
  colorOf,
  mode,
  height,
  onZoom,
  label,
  format = formatCount,
  busy,
  marks = [],
  band = null,
}: {
  buckets: Buckets
  from: number
  to: number
  colorOf(s: Series): string
  mode: 'stacked' | 'lines'
  height: number
  onZoom?(r: { from: number; to: number }): void
  label: string
  format?: (n: number) => string
  busy?: boolean
  /** Horizontal reference lines (a monitor's threshold and recovery), kept inside the y range. */
  marks?: { value: number; label: string; kind: 'threshold' | 'recovery' }[]
  /** The stretch that may still be arriving (`lagBand`): shaded, its buckets muted. */
  band?: { from: number; to: number; title: string } | null
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const [drag, setDrag] = useState<{ x0: number; x1: number } | null>(null)
  const ph = height - M.top - M.bottom
  const max0 = Math.max(mode === 'stacked' ? Math.max(0, ...stackTotals(buckets)) : seriesMax(buckets), ...marks.map((m) => m.value * 1.1))
  const yTicks = niceTicks(max0, ph < 80 ? 2 : 4)
  const yLabel = (v: number) => (v === 0 ? '0' : format(v))
  // room for the widest y label (10px mono ≈ 6px a character)
  const left = Math.max(...yTicks.map((v) => yLabel(v).length)) * 6 + 10
  const pw = Math.max(0, width - left - M.right)
  const span = to - from
  const x = (t: number) => ((t - from) / span) * pw
  const top = yTicks[yTicks.length - 1] || 1
  const y = (v: number) => ph - (v / top) * ph
  const { ticks } = timeTicks(from, to, Math.max(2, Math.floor(pw / 90)), localOffsetMs(from))
  const slot = (buckets.bucketMs / span) * pw
  const barW = Math.max(1, slot - (slot > 4 ? 1 : 0))
  const dateTicks = span > 86400_000

  const plotX = (e: React.PointerEvent) => e.clientX - (e.currentTarget as SVGElement).getBoundingClientRect().left - left
  const indexAt = (px: number) => {
    const t = from + (px / pw) * span
    const i = Math.floor((t - buckets.starts[0]) / buckets.bucketMs)
    return i >= 0 && i < buckets.starts.length ? i : null
  }

  // a new range can have fewer buckets than the one hovered
  const h = hover !== null && hover < buckets.starts.length ? hover : null
  const total = h === null ? 0 : buckets.series.reduce((a, s) => a + (s.values[h] || 0), 0)
  return (
    <div ref={ref} className="relative select-none">
      <div className="text-muted flex h-4 items-center gap-3 overflow-clip text-[11px] whitespace-nowrap" aria-live="polite">
        {h !== null ? (
          <>
            <span className="text-base-content font-mono">{formatTime(buckets.starts[h], { date: dateTicks, millis: false })}</span>
            {inBand(buckets.starts[h], buckets.bucketMs, band) && <span>still arriving</span>}
            {mode === 'stacked' && <span>total <span className="font-mono">{format(total)}</span></span>}
            {buckets.series
              .filter((s) => s.values[h] || s.values[h] === 0 && mode === 'lines')
              .slice(0, 8)
              .map((s) => (
                <span key={s.key} className="flex items-center gap-1">
                  <span className="swatch" style={{ background: colorOf(s) }} />
                  {s.label} <span className="font-mono">{format(s.values[h])}</span>
                </span>
              ))}
          </>
        ) : (
          onZoom && <span>Drag across the chart to zoom</span>
        )}
      </div>
      {width > 0 && (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={label}
          className={`block ${onZoom ? 'cursor-crosshair' : ''} ${busy ? 'opacity-60' : ''}`}
          onPointerDown={(e) => {
            if (!onZoom || e.button !== 0) return
            try {
              e.currentTarget.setPointerCapture(e.pointerId)
            } catch {
              // synthetic or already released pointers: the drag still works inside the chart
            }
            const px = plotX(e)
            setDrag({ x0: px, x1: px })
          }}
          onPointerMove={(e) => {
            const px = plotX(e)
            setHover(px >= 0 && px <= pw ? indexAt(px) : null)
            if (drag) setDrag({ ...drag, x1: px })
          }}
          onPointerLeave={() => !drag && setHover(null)}
          onPointerUp={() => {
            if (!drag) return
            const r = zoomRange(drag.x0, drag.x1, pw, from, to)
            setDrag(null)
            if (r && onZoom) onZoom(r)
          }}
          onPointerCancel={() => setDrag(null)}
        >
          <g transform={`translate(${left},${M.top})`}>
            {yTicks.map((v) => (
              <g key={v}>
                <line className="chart-grid" x1={0} x2={pw} y1={y(v) + 0.5} y2={y(v) + 0.5} strokeOpacity={v === 0 ? 1 : 0.5} />
                <text className="chart-axis" x={-6} y={y(v)} dy="0.32em" textAnchor="end">
                  {yLabel(v)}
                </text>
              </g>
            ))}
            {ticks.map((t) => (
              <text key={t} className="chart-axis" x={x(t)} y={ph + 12} textAnchor="middle">
                {tickLabel(t, dateTicks)}
              </text>
            ))}
            {marks.map((m) => (
              <g key={m.kind}>
                <line className={`chart-mark chart-mark-${m.kind}`} x1={0} x2={pw} y1={y(m.value) + 0.5} y2={y(m.value) + 0.5} />
                <text className="chart-axis" x={pw - 4} y={y(m.value) - 3} textAnchor="end">
                  {m.label}
                </text>
              </g>
            ))}
            {band && x(band.to) > x(band.from) && (
              <g>
                <title>{band.title}</title>
                <rect className="chart-lag" x={Math.max(0, x(band.from))} width={Math.min(pw, x(band.to)) - Math.max(0, x(band.from))} y={0} height={ph} />
                <line className="chart-lag-edge" x1={Math.round(x(band.from)) + 0.5} x2={Math.round(x(band.from)) + 0.5} y1={0} y2={ph} />
              </g>
            )}
            {h !== null && <rect className="chart-hover" x={Math.max(0, x(buckets.starts[h]))} width={barW} y={0} height={ph} />}
            {mode === 'stacked'
              ? buckets.starts.map((t, i) => {
                  let acc = 0
                  const bx = Math.max(0, x(t))
                  const w = Math.min(barW, pw - bx, x(t) + barW - bx)
                  if (w <= 0) return null
                  return (
                    <g key={t} className={inBand(t, buckets.bucketMs, band) ? 'chart-arriving' : undefined}>
                      {buckets.series.map((s) => {
                        const v = s.values[i]
                        if (!v) return null
                        const y0 = y(acc)
                        acc += v
                        const y1 = y(acc)
                        return <rect key={s.key} x={bx} width={w} y={y1} height={Math.max(1, y0 - y1)} fill={colorOf(s)} />
                      })}
                    </g>
                  )
                })
              : buckets.series.map((s) => (
                  <path key={s.key} fill="none" stroke={colorOf(s)} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" d={linePath(s.values, buckets.starts, (t) => Math.max(0, Math.min(pw, x(t + buckets.bucketMs / 2))), y)} />
                ))}
            {/* lines can't mute per bucket: a veil over the band does it */}
            {mode === 'lines' && band && x(band.to) > x(band.from) && <rect className="chart-veil" x={Math.max(0, x(band.from))} width={Math.min(pw, x(band.to)) - Math.max(0, x(band.from))} y={0} height={ph} pointerEvents="none" />}
            {drag && Math.abs(drag.x1 - drag.x0) > 1 && (
              <rect className="chart-select" x={Math.max(0, Math.min(drag.x0, drag.x1))} width={Math.min(pw, Math.max(drag.x0, drag.x1)) - Math.max(0, Math.min(drag.x0, drag.x1))} y={0} height={ph} />
            )}
          </g>
        </svg>
      )}
    </div>
  )
}

/** `HH:mm` (with seconds when it has some); over more than a day, midnight is its date, `MM-DD`. */
function tickLabel(t: number, dates: boolean): string {
  const [day, time] = formatTime(t, { millis: false, date: true }).split(' ')
  if (dates) return time === '00:00:00' ? day.slice(5) : time.slice(0, 5)
  return time.slice(0, t % 60_000 ? 8 : 5)
}

/** A line through the buckets that have a value; empty buckets break it (a lone point is a dot). */
function linePath(values: number[], starts: number[], x: (t: number) => number, y: (v: number) => number): string {
  let d = ''
  let open = false
  values.forEach((v, i) => {
    if (!Number.isFinite(v)) return void (open = false)
    const p = `${x(starts[i]).toFixed(1)},${y(v).toFixed(1)}`
    const next = values[i + 1]
    d += open ? `L${p}` : `M${p}${Number.isFinite(next) ? '' : 'h0'}`
    open = true
  })
  return d
}

/** Series names with their colour and total. */
/** `format` null: no totals (they mean nothing for averages and percentiles). */
export function Legend({ series, colorOf, format = formatCount, onPick }: { series: Series[]; colorOf(s: Series): string; format?: ((n: number) => string) | null; onPick?(s: Series, exclude: boolean): void }) {
  if (series.length < 2 && !onPick) return null
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[12px]" aria-label="Series">
      {series.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <span className="swatch" style={{ background: colorOf(s) }} />
          {onPick && !s.other ? (
            <button type="button" className="link link-hover max-w-64 truncate" onClick={(e) => onPick(s, e.altKey)} title="Filter by this value (Alt: exclude)">
              {s.label}
            </button>
          ) : (
            <span className={s.other || s.none ? 'text-muted' : ''}>{s.label}</span>
          )}
          {format && <span className="text-muted font-mono">{format(s.total)}</span>}
        </li>
      ))}
    </ul>
  )
}
