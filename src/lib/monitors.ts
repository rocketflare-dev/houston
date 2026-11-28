import type { BucketRow } from '../../shared/chart'
import type { GroupStateName, MonitorSpec, MonitorSpecInput, MonitorStateName, Transition } from '../../shared/monitors'

export type MonitorStatus = {
  state: MonitorStateName
  since: number
  lastValue: number | null
  lastEvalAt: number | null
  nextEvalAt: number
  windowFrom: number | null
  windowTo: number | null
  errors: number
  lastError: string | null
}
export type Monitor = MonitorSpec & { id: string; projectId: string; mutedUntil: number | null; createdAt: number; updatedAt: number; status: MonitorStatus }
export type MonitorGroup = { key: string; state: GroupStateName; since: number; value: number | null; open: boolean; notifiedAt: number | null; seenAt: number }
export type AlertEvent = { id: number; group: string | null; at: number; from: string | null; to: string; value: number | null; threshold: number; windowFrom: number; windowTo: number; notice: string | null; error: string | null }
export type ChannelOption = { id: string; name: string; kind: 'email' | 'slack'; summary: string }
export type AdminChannel = { id: string; name: string; config: { kind: 'email'; to: string[] } | { kind: 'slack'; hint: string }; monitors: number; createdAt: number; updatedAt: number }
export type TestResult = {
  window: { from: number; to: number }
  state: GroupStateName
  value: number | null
  groups: { key: string; value: number | null; state: GroupStateName }[]
  transitions: Transition[]
  notices: number
  truncated: boolean
  meta: { ms: number; bytesScanned: number }
}
export type SeriesResult = { buckets: BucketRow[]; bucketSeconds: number; topN: number | null; meta: { from: number; to: number; ms: number; bytesScanned: number } }
export type { MonitorSpecInput }

/** Muted now (muted_until in the future). */
export const isMuted = (m: Pick<Monitor, 'mutedUntil'>, now = Date.now()) => m.mutedUntil !== null && m.mutedUntil > now
/** Muted with no end (the API's MUTE_FOREVER is far beyond this). */
export const mutedForever = (m: Pick<Monitor, 'mutedUntil'>) => m.mutedUntil !== null && m.mutedUntil > Date.now() + 365 * 86400_000

/** The spec part of a monitor (what PUT takes). */
export function specOf(m: Monitor): MonitorSpecInput {
  return {
    name: m.name,
    signal: m.signal,
    filters: m.filters,
    ...(m.search && { search: m.search }),
    agg: m.agg,
    ...(m.groupBy && { groupBy: m.groupBy }),
    op: m.op,
    threshold: m.threshold,
    recovery: m.recovery,
    windowMs: m.windowMs,
    intervalMs: m.intervalMs,
    renotifyMs: m.renotifyMs,
    enabled: m.enabled,
    channelIds: m.channelIds,
  }
}
