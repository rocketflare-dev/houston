import type { ProjectRef } from '../../shared/types'
import type { GroupStateName, MonitorSpec, MonitorSpecInput, MonitorStateName } from '../../shared/monitors'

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
/** In a list: with its project, as `?project=*` lists every one's. */
export type ProjectMonitor = Monitor & { project: ProjectRef }
export type MonitorGroup = { key: string; state: GroupStateName; since: number; value: number | null; open: boolean; notifiedAt: number | null; seenAt: number }
export type AlertEvent = { id: number; group: string | null; at: number; from: string | null; to: string; value: number | null; threshold: number; windowFrom: number; windowTo: number; notice: string | null; error: string | null }
export type ChannelOption = { id: string; name: string; kind: 'email' | 'slack' | 'echo'; summary: string }
export type AdminChannel = { id: string; name: string; config: { kind: 'email'; to: string[] } | { kind: 'slack'; hint: string } | { kind: 'echo'; url: string; channel: string; hint: string }; monitors: number; issueProjects: number; createdAt: number; updatedAt: number }
export type { MonitorSpecInput }
export { specOf } from '../../shared/monitor-draft'

export { monitorHref, monitorsHref } from '../../shared/monitors'

/** Muted now (muted_until in the future). */
export const isMuted = (m: Pick<Monitor, 'mutedUntil'>, now = Date.now()) => m.mutedUntil !== null && m.mutedUntil > now
/** Muted with no end (the API's MUTE_FOREVER is far beyond this). */
export const mutedForever = (m: Pick<Monitor, 'mutedUntil'>) => m.mutedUntil !== null && m.mutedUntil > Date.now() + 365 * 86400_000
