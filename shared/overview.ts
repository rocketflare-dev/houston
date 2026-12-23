// `GET /api/overview` (worker/overview.ts): is anything wrong, in any project? As the Worker sends it; the SPA and the
// CLI read it too.
import type { IssueListItem, IssuesResponse } from './issues/api.ts'
import type { MonitorSpec, MonitorStateName } from './monitors.ts'
import type { ProjectRef } from './types.ts'

/** How far back the overview looks. */
export const OVERVIEW_LAST = '24h'
/** Issues listed under attention; `moreIssues` counts the rest. */
export const ATTENTION_ISSUES = 10

/**
 * Open issues seen in the window, in the environment the project's issue list shows by default, so a count is what that
 * list has. new: first seen in the window; regressed: open again after being resolved, whenever that was. One can be both.
 */
export type OverviewIssueCounts = { open: number; new: number; regressed: number }
/** total: every monitor, disabled ones too; firing and error: enabled ones, muted ones too. */
export type OverviewMonitorCounts = { total: number; firing: number; error: number }
/** Rows of every signal since UTC midnight. */
export type OverviewReceived = { accepted: number; rejected: number; failed: number }

export type OverviewProject = ProjectRef & { issues: OverviewIssueCounts; monitors: OverviewMonitorCounts; received: OverviewReceived }

/** An enabled monitor that is firing, or whose query fails. */
export type OverviewMonitor = Pick<MonitorSpec, 'name' | 'agg' | 'op' | 'threshold' | 'windowMs' | 'groupBy'> & {
  id: string
  project: ProjectRef
  state: Extract<MonitorStateName, 'firing' | 'error'>
  since: number
  lastValue: number | null
  lastError: string | null
  /** null: not muted now */
  mutedUntil: number | null
}

/** An open issue that is new or regressed, with its occurrences in the window (`spark`: per `series.stepMs`). */
export type OverviewIssue = IssueListItem

export type OverviewResponse = {
  window: { from: number; to: number }
  /** the hours the issues' `spark` counts in */
  series: IssuesResponse['series']
  /** false when ISSUES is off: nothing new is recorded */
  recording: boolean
  /** by name */
  projects: OverviewProject[]
  attention: {
    /** in that state the longest first */
    monitors: OverviewMonitor[]
    /** latest seen first, at most ATTENTION_ISSUES */
    issues: OverviewIssue[]
    moreIssues: number
  }
}
