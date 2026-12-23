// The overview of every project (GET /api/overview): issues, monitors and what was received, from D1 alone.
import { ATTENTION_ISSUES, type OverviewMonitor, type OverviewResponse } from '../../shared/overview'
import { receivedOn } from './ingest-stats'
import { issueOverview } from './issues/store'
import { listMonitors, type ProjectMonitor } from './monitors/store'
import { listProjectRefs } from './projects'

const needsAttention = (m: ProjectMonitor) => m.enabled && (m.status.state === 'firing' || m.status.state === 'error')

const toAttention = (m: ProjectMonitor, now: number): OverviewMonitor => ({
  id: m.id,
  project: m.project,
  name: m.name,
  agg: m.agg,
  op: m.op,
  threshold: m.threshold,
  windowMs: m.windowMs,
  ...(m.groupBy && { groupBy: m.groupBy }),
  state: m.status.state as OverviewMonitor['state'],
  since: m.status.since,
  lastValue: m.status.lastValue,
  lastError: m.status.lastError,
  mutedUntil: m.mutedUntil !== null && m.mutedUntil > now ? m.mutedUntil : null,
})

export async function overviewOf(db: D1Database, w: { from: number; to: number }): Promise<Omit<OverviewResponse, 'recording'>> {
  const projects = await listProjectRefs(db)
  const [issues, monitors, received] = await Promise.all([issueOverview(db, projects, w, ATTENTION_ISSUES), listMonitors(db, projects), receivedOn(db, w.to)])
  const attention = monitors.filter(needsAttention)
  return {
    window: w,
    series: issues.series,
    projects: projects.map((p) => {
      const firing = attention.filter((m) => m.project.id === p.id && m.status.state === 'firing').length
      const error = attention.filter((m) => m.project.id === p.id && m.status.state === 'error').length
      return {
        ...p,
        issues: issues.counts.get(p.id) ?? { open: 0, new: 0, regressed: 0 },
        monitors: { total: monitors.filter((m) => m.project.id === p.id).length, firing, error },
        received: received.get(p.id) ?? { accepted: 0, rejected: 0, failed: 0 },
      }
    }),
    attention: {
      monitors: attention.sort((a, b) => a.status.since - b.status.since).map((m) => toAttention(m, w.to)),
      issues: issues.attention,
      moreIssues: issues.more,
    },
  }
}
