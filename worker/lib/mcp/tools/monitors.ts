// Monitors: list, get, events, test, series, create, edit, delete, mute, unmute. A test stores nothing and notifies
// nobody, of a saved monitor or not.
import { EVENTS_LIMIT, isMonitorId, muteBody, newSpec, SERIES_DEFAULT_HOURS, seriesSpec, specFrom, specOf, testSpec } from '../../../../shared/monitor-draft'
import type { MonitorSpecInput } from '../../../../shared/monitors'
import { ToolError } from '../errors'
import { allProjectsArg, enc, filtersArg, flag, number, ON_REQUEST, projectArg, projectOf, projectsOf, strings, text, tool } from '../tool'

/** A monitor's spec, field by field. */
export const specArgs = {
  ...filtersArg,
  name: text('monitor name').optional(),
  signal: text('logs (default) or spans').optional(),
  search: text('free text').optional(),
  agg: text('what to measure (default count): error_ratio, p95:duration_ns, …').optional(),
  by: text('alert per value of this one field').optional(),
  op: text('gt (default), gte, lt or lte').optional(),
  threshold: number('alert when the value passes this; error_ratio is 0 to 1, durations are ns').optional(),
  recovery: text('resolve only past this number; none to clear').optional(),
  window: text('evaluation window: 1m 2m 5m 10m 15m 30m 1h 2h 3h 6h 12h 24h (default 5m)').optional(),
  every: text('how often: 1m 2m 5m 10m 15m 30m 1h (default 5m)').optional(),
  renotify: text('remind while firing: 30m 1h 2h 4h 12h 24h, or none').optional(),
  channel: strings('channel ids to notify, from channels_list').optional(),
  enabled: flag('evaluate it').optional(),
  disabled: flag('don’t evaluate it').optional(),
}
const monitorId = { id: text('from monitors_list or overview'), ...projectArg }
const savedId = { id: text('a saved monitor (monitors_list); the spec’s arguments are then ignored').optional() }

/** The saved monitor asked about, or null for a spec. */
function savedOf(id: string | undefined): string | null {
  if (id === undefined) return null
  if (!isMonitorId(id)) throw new ToolError('invalid_arguments', `${id} is not a monitor id.`, 'monitors_list has the ids; leave id out to try a spec.')
  return id
}

export const monitorTools = [
  tool({
    name: 'monitors_list',
    title: 'Monitors',
    description: 'A project’s monitors (alerts on a query), or every project’s: condition, state, last value, and whether each is muted.',
    input: { ...projectArg, ...allProjectsArg },
    writes: false,
    run: (api, a) => api.request('GET', '/api/monitors', { query: { project: projectsOf(a) } }),
  }),
  tool({
    name: 'monitors_get',
    title: 'Monitor',
    description: 'One monitor: its condition, its state, and the state of each group. For what it did over time, monitors_events and monitors_series.',
    input: monitorId,
    writes: false,
    run: (api, a) => api.request('GET', `/api/monitors/${enc(a.id)}`, { query: { project: projectOf(a) } }),
  }),
  tool({
    name: 'monitors_events',
    title: 'Monitor history',
    description: 'A monitor’s state changes, newest first: when it fired and resolved, with what value.',
    input: { id: text('from monitors_list'), ...projectArg, limit: number(`default ${EVENTS_LIMIT}, at most 200`).optional(), before: number('older than this (epoch ms), for the next page').optional() },
    writes: false,
    run: (api, a) => api.request('GET', `/api/monitors/${enc(a.id)}/events`, { query: { project: projectOf(a), limit: a.limit ?? String(EVENTS_LIMIT), before: a.before } }),
  }),
  tool({
    name: 'monitors_test',
    title: 'Test a monitor',
    description: 'Evaluates a saved monitor now, or a condition that isn’t saved (threshold required): value, state, and how many notices it would send. Saves nothing and notifies nobody.',
    input: { ...savedId, ...projectArg, ...specArgs },
    writes: false,
    run: async (api, a) => {
      const query = { project: projectOf(a) }
      const id = savedOf(a.id)
      return id ? api.request('POST', `/api/monitors/${enc(id)}/test`, { query, body: {} }) : api.request('POST', '/api/monitors/test', { query, body: { spec: testSpec(a.filters ?? [], a) } })
    },
  }),
  tool({
    name: 'monitors_series',
    title: 'Monitor values over time',
    description: 'What a monitor, or a condition that isn’t saved, measured per window over the last hours. Use it to pick a threshold.',
    input: { ...savedId, ...projectArg, ...specArgs, hours: number(`1, 3, 6, 12 or 24 (default ${SERIES_DEFAULT_HOURS})`).optional() },
    writes: false,
    run: async (api, a) => {
      const query = { project: projectOf(a) }
      const hours = a.hours ?? String(SERIES_DEFAULT_HOURS)
      const id = savedOf(a.id)
      return id
        ? api.request('GET', `/api/monitors/${enc(id)}/series`, { query: { ...query, hours } })
        : api.request('POST', '/api/monitors/series', { query, body: { spec: seriesSpec(a.filters ?? [], a), hours: Number(hours) } })
    },
  }),
  tool({
    name: 'monitors_create',
    title: 'Create a monitor',
    description: `Creates a monitor, which is checked from now on and notifies its channels when it fires. Needs name and threshold. Try the same arguments with monitors_test first (monitors_series helps pick the threshold); channel ids come from channels_list, and without any nobody is notified. ${ON_REQUEST}`,
    input: { ...projectArg, ...specArgs },
    writes: true,
    run: (api, a) => api.request('POST', '/api/monitors', { query: { project: projectOf(a) }, body: newSpec(a.filters ?? [], a) }),
  }),
  tool({
    name: 'monitors_edit',
    title: 'Edit a monitor',
    description: `Changes a monitor: only the arguments given change, the defaults named are for new ones. filters and channel replace the whole list ([] empties it); search and by are cleared by "". A new query or window starts its state again from ok. ${ON_REQUEST}`,
    input: { ...monitorId, ...specArgs },
    writes: true,
    destructive: true,
    idempotent: true,
    run: async (api, a) => {
      const query = { project: projectOf(a) }
      const path = `/api/monitors/${enc(a.id)}`
      const saved = specOf((await api.request<{ monitor: MonitorSpecInput }>('GET', path, { query })).monitor)
      return api.request('PUT', path, { query, body: specFrom(a.filters ?? [], a, a.filters ? { ...saved, filters: [] } : saved) })
    },
  }),
  tool({
    name: 'monitors_delete',
    title: 'Delete a monitor',
    description: `Deletes a monitor and its history for good. To silence it, monitors_mute; to stop it, monitors_edit with disabled. ${ON_REQUEST}`,
    input: monitorId,
    writes: true,
    destructive: true,
    idempotent: true,
    run: (api, a) => api.request('DELETE', `/api/monitors/${enc(a.id)}`, { query: { project: projectOf(a) } }),
  }),
  tool({
    name: 'monitors_mute',
    title: 'Mute a monitor',
    description: `Stops a monitor’s notifications, for a time or until monitors_unmute; it is still checked. ${ON_REQUEST}`,
    input: { ...monitorId, for: text('for this long: 30m, 2h, 1d… (at most 30d; default until unmuted)').optional() },
    writes: true,
    run: (api, a) => api.request('POST', `/api/monitors/${enc(a.id)}/mute`, { query: { project: projectOf(a) }, body: muteBody(a.for) }),
  }),
  tool({
    name: 'monitors_unmute',
    title: 'Unmute a monitor',
    description: `Lets a muted monitor notify again. ${ON_REQUEST}`,
    input: monitorId,
    writes: true,
    idempotent: true,
    run: (api, a) => api.request('POST', `/api/monitors/${enc(a.id)}/unmute`, { query: { project: projectOf(a) }, body: {} }),
  }),
]
