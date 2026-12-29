import type { OverviewResponse } from '../../../../shared/overview'
import { tool } from '../tool'

export const overviewTools = [
  tool({
    name: 'overview',
    title: 'Overview',
    description:
      'Every project over the last 24 hours: monitors firing or in error, new and regressed issues, and rows received. Start here for "is anything wrong?"; it scans no telemetry. Then issues_get or monitors_get with the entry’s project.slug.',
    input: {},
    writes: false,
    run: (api) => api.request<OverviewResponse>('GET', '/api/overview'),
  }),
]
