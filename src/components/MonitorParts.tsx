import { useMemo } from 'react'
import { toBuckets, type Series } from '../../shared/chart'
import { assignSeries, seriesVar } from '../../shared/colors'
import { formatValue, ZERO_WHEN_EMPTY, type MonitorStateName } from '../../shared/monitors'
import type { AggFn } from '../../shared/query/ast'
import { ApiError } from '../lib/api'
import type { MonitorSeriesResponse } from '../../shared/query/responses'
import type { Async } from '../lib/useAsync'
import { ErrorState } from './States'
import { Legend, TimeChart } from './TimeChart'

const LABEL: Record<MonitorStateName | 'pending' | 'disabled', string> = { ok: 'OK', firing: 'Firing', resolved: 'Resolved', no_data: 'No data', error: 'Error', pending: 'Pending', disabled: 'Disabled' }
const TONE: Record<MonitorStateName | 'pending' | 'disabled', string> = { ok: 'tone-success', firing: 'tone-error', resolved: 'tone-success', no_data: 'tone-warning', error: 'tone-warning', pending: 'tone-muted', disabled: 'tone-muted' }

/** A state as text with a dot in its colour. Never evaluated: pending; disabled overrides. */
export function StateBadge({ state, evaluated = true, enabled = true }: { state: MonitorStateName | string; evaluated?: boolean; enabled?: boolean }) {
  const s = (!enabled ? 'disabled' : !evaluated ? 'pending' : state) as keyof typeof LABEL
  return <span className={`state-badge ${TONE[s] ?? 'tone-muted'}`}>{LABEL[s] ?? state}</span>
}

/** The value per window over the last hours, with the threshold (and recovery) as dashed lines. */
export function MonitorChart({
  series,
  agg,
  groupBy,
  threshold,
  recovery,
  height = 150,
}: {
  series: Async<MonitorSeriesResponse>
  agg: { fn: AggFn; field?: string }
  groupBy?: string
  threshold: number | null
  recovery: number | null
  height?: number
}) {
  const d = series.data
  const zero = ZERO_WHEN_EMPTY.includes(agg.fn)
  const buckets = useMemo(
    () => (d ? toBuckets(d.buckets, { from: d.meta.from, to: d.meta.to, bucketSeconds: d.bucketSeconds, field: groupBy, gaps: !zero }) : null),
    [d, groupBy, zero],
  )
  const colors = useMemo(() => assignSeries((buckets?.series ?? []).filter((s) => !s.other && !s.none).map((s) => s.key)), [buckets])
  const colorOf = (s: Series) => (s.other || s.none ? 'var(--text-muted)' : groupBy ? seriesVar(colors.get(s.key) ?? 1) : seriesVar(1))
  const format = (n: number) => formatValue(agg, n)
  if (series.error) return series.error instanceof ApiError && series.error.code === 'not_configured' ? <ErrorState error={series.error} /> : <ErrorState error={series.error} onRetry={series.reload} />
  if (!d || !buckets) return <div style={{ height: height + 16 }} className="text-muted flex items-center justify-center">{series.loading ? 'Loading the chart…' : ''}</div>
  const marks = [
    ...(threshold !== null && Number.isFinite(threshold) ? [{ value: threshold, label: `threshold ${format(threshold)}`, kind: 'threshold' as const }] : []),
    ...(recovery !== null && Number.isFinite(recovery) ? [{ value: recovery, label: `recovery ${format(recovery)}`, kind: 'recovery' as const }] : []),
  ]
  return (
    <div className="flex flex-col gap-1">
      <TimeChart buckets={buckets} from={d.meta.from} to={d.meta.to} colorOf={colorOf} mode="lines" height={height} format={format} busy={series.loading} marks={marks} label="Monitor value per window, with the threshold" />
      {groupBy && <Legend series={buckets.series} colorOf={colorOf} format={null} />}
    </div>
  )
}
