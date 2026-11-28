import { useMemo } from 'react'
import { toBuckets, type BucketRow, type Series } from '../../shared/chart'
import { assignSeries, SEVERITY_ORDER, seriesVar, severityTone, statusTone, toneVar } from '../../shared/colors'
import { formatCount, formatDuration, formatPercent } from '../../shared/format'
import type { AggFn } from '../../shared/query/ast'
import { ApiError } from '../lib/api'
import type { Async } from '../lib/useAsync'
import { ErrorState } from './States'
import { Legend, TimeChart } from './TimeChart'

export type HistogramResult = { buckets: BucketRow[]; bucketSeconds: number; topN: number | null; meta: { from: number; to: number; ms: number; bytesScanned: number } }

/** How an aggregate's values read: durations for duration_ns, percents for error rates, counts otherwise. */
export function aggFormat(agg?: { fn: AggFn; field?: string }): (n: number) => string {
  if (agg?.fn === 'error_ratio') return formatPercent
  if (agg?.field === 'duration_ns' && agg.fn !== 'count_distinct') return (n) => formatDuration(n)
  return formatCount
}

/**
 * The chart above the results. Events mode: counts stacked by severity (logs) or status (spans) in state colours.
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
}: {
  hist: Async<HistogramResult>
  from: number
  to: number
  field: string | undefined
  agg?: { fn: AggFn; field?: string }
  onZoom(r: { from: number; to: number }): void
  onPick?(s: Series, exclude: boolean): void
  height: number
}) {
  const d = hist.data
  const mode = !agg ? 'severity' : agg.fn === 'count' || agg.fn === 'sum' ? 'stacked' : 'lines'
  const buckets = useMemo(
    () => toBuckets(d?.buckets ?? [], { from: d?.meta.from ?? from, to: d?.meta.to ?? to, bucketSeconds: d?.bucketSeconds ?? 60, field, gaps: mode === 'lines', order: field === 'severity' ? SEVERITY_ORDER : field === 'status' ? ['ERROR', 'OK', 'UNSET'] : undefined }),
    [d, from, to, field, mode],
  )
  const colors = useMemo(() => assignSeries(buckets.series.filter((s) => !s.other && !s.none).map((s) => s.key)), [buckets])
  const colorOf = (s: Series) => {
    if (mode === 'severity') return toneVar(field === 'status' ? statusTone(s.key) : severityTone(s.key))
    if (s.other || s.none) return 'var(--text-muted)'
    return field ? seriesVar(colors.get(s.key) ?? 1) : seriesVar(1)
  }
  const format = aggFormat(agg)
  // the results pane says it already
  if (hist.error instanceof ApiError && hist.error.code === 'not_configured') return null
  if (hist.error) return <ErrorState error={hist.error} onRetry={hist.reload} />
  const hasOther = buckets.series.some((s) => s.other)
  return (
    <div className="flex flex-col gap-1">
      <TimeChart
        buckets={buckets}
        from={d?.meta.from ?? from}
        to={d?.meta.to ?? to}
        colorOf={colorOf}
        mode={mode === 'lines' ? 'lines' : 'stacked'}
        height={height}
        onZoom={onZoom}
        format={format}
        busy={hist.loading}
        label={`${agg ? 'Aggregate' : 'Event count'} over time${field ? ` by ${field}` : ''}`}
      />
      <div className="flex items-start gap-3">
        <Legend series={buckets.series} colorOf={colorOf} format={mode === 'lines' ? null : format} onPick={onPick} />
        {hasOther && d?.topN && <span className="text-muted ms-auto shrink-0 text-[12px]">Top {d.topN} by rows; the rest are summed as “other”.</span>}
      </div>
    </div>
  )
}
