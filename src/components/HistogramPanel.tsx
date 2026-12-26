import { useMemo } from 'react'
import { lagBand, SEARCH_LAG_TEXT } from '../../shared/freshness'
import { toBuckets, type Series } from '../../shared/chart'
import { assignSeries, SEVERITY_ORDER, seriesVar, severityTone, statusTone, toneVar } from '../../shared/colors'
import { formatCount, formatDuration, formatPercent } from '../../shared/format'
import type { AggFn } from '../../shared/query/ast'
import type { HistogramResponse } from '../../shared/query/responses'
import { ApiError } from '../lib/api'
import { onLinkClick } from '../lib/router'
import type { Async } from '../lib/useAsync'
import { ErrorState } from './States'
import { Legend, TimeChart } from './TimeChart'

const LAG_NOTE = `Still arriving: search lags ingest by ${SEARCH_LAG_TEXT}. Live tail shows it now.`


/** How an aggregate's values read: durations for duration_ns, percents for error rates, counts otherwise. */
export function aggFormat(agg?: { fn: AggFn; field?: string }): (n: number) => string {
  if (agg?.fn === 'error_ratio') return formatPercent
  if (agg?.field === 'duration_ns' && agg.fn !== 'count_distinct') return (n) => formatDuration(n)
  return formatCount
}

/**
 * The chart above the results. Rows mode: counts stacked by severity (logs) or status (spans) in state colours.
 * Aggregate mode: the aggregate per bucket, one series per value of the first group-by (stacked for count and sum,
 * lines otherwise), in series colours.
 */
export function HistogramPanel({
  hist,
  from,
  to,
  field,
  agg,
  onZoom,
  onPick,
  height,
  label,
  colors: given,
  format: asked,
  note,
}: {
  hist: Async<HistogramResponse>
  from: number
  to: number
  field: string | undefined
  agg?: { fn: AggFn; field?: string }
  onZoom(r: { from: number; to: number }): void
  onPick?(s: Series, exclude: boolean): void
  height: number
  /** what the chart shows, for screen readers */
  label?: string
  /** series colour steps the page has chosen, so that other parts of it can use the same ones */
  colors?: Map<string, number>
  /** how the values read, when the aggregate doesn't say (money) */
  format?: (n: number) => string
  /** what the chart leaves out or sums up, after the legend */
  note?: string | null
}) {
  const d = hist.data
  const mode = !agg ? 'severity' : agg.fn === 'count' || agg.fn === 'sum' ? 'stacked' : 'lines'
  const buckets = useMemo(
    () => toBuckets(d?.buckets ?? [], { from: d?.meta.from ?? from, to: d?.meta.to ?? to, bucketSeconds: d?.bucketSeconds ?? 60, field, gaps: mode === 'lines', order: field === 'severity' ? SEVERITY_ORDER : field === 'status' ? ['ERROR', 'OK', 'UNSET'] : undefined }),
    [d, from, to, field, mode],
  )
  const colors = useMemo(() => given ?? assignSeries(buckets.series.filter((s) => !s.other && !s.none).map((s) => s.key)), [given, buckets])
  const colorOf = (s: Series) => {
    if (mode === 'severity') return toneVar(field === 'status' ? statusTone(s.key) : severityTone(s.key))
    if (s.other || s.none) return 'var(--text-muted)'
    return field ? seriesVar(colors.get(s.key) ?? 1) : seriesVar(1)
  }
  const format = asked ?? aggFormat(agg)
  // the band is measured from when the result arrived (≈ when the query ran), not from each re-render
  const asOf = useMemo(() => (d ? Date.now() : 0), [d])
  const cf = d?.meta.from ?? from
  const ct = d?.meta.to ?? to
  const band = d ? lagBand(cf, ct, asOf) : null
  // the results pane says it already
  if (hist.error instanceof ApiError && hist.error.code === 'not_configured') return null
  if (hist.error) return <ErrorState error={hist.error} onRetry={hist.reload} />
  const hasOther = buckets.series.some((s) => s.other)
  return (
    <div className="flex flex-col gap-1">
      <TimeChart
        buckets={buckets}
        from={cf}
        to={ct}
        band={band && { ...band, title: LAG_NOTE }}
        colorOf={colorOf}
        mode={mode === 'lines' ? 'lines' : 'stacked'}
        height={height}
        onZoom={onZoom}
        format={format}
        busy={hist.loading}
        label={label ?? `${agg ? 'Aggregate' : 'Event count'} over time${field ? ` by ${field}` : ''}`}
      />
      <div className="flex items-start gap-3">
        <Legend series={buckets.series} colorOf={colorOf} format={mode === 'lines' ? null : format} onPick={onPick} />
        {band && (
          <span className="text-muted ms-auto flex shrink-0 items-center gap-1.5 text-[12px]">
            <span className="lag-swatch" aria-hidden />
            Still arriving: search lags ingest by {SEARCH_LAG_TEXT}.{' '}
            <a href="/tail" onClick={onLinkClick} className="link">
              Live tail
            </a>{' '}
            shows it now.
          </span>
        )}
        {hasOther && d?.topN && <span className={`text-muted shrink-0 text-[12px] ${band ? '' : 'ms-auto'}`}>Top {d.topN} by rows; the rest are summed as “other”.</span>}
      </div>
      {note && <p className="text-muted text-[12px]">{note}</p>}
    </div>
  )
}
