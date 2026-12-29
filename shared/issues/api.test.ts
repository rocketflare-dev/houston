import { describe, expect, it } from 'vitest'
import { CliSyntaxError } from '../query/cli-filters.ts'
import { alertsFrom, changesAlerts, HOUR_MS, issueSeries, issuesQuery } from './api.ts'

describe('issueSeries', () => {
  const to = Date.parse('2026-12-01T10:30:00Z')
  it.each([[1, 1], [24, 1], [7 * 24, 6], [30 * 24, 24]])('covers %i h in steps of %i h', (hours, step) => {
    const from = to - hours * HOUR_MS
    const s = issueSeries(from, to)
    expect(s.stepMs).toBe(step * HOUR_MS)
    expect(s.from % HOUR_MS).toBe(0)
    expect(s.from).toBeLessThanOrEqual(from)
    // the last hour of the window has a point, and no point starts after it
    expect(Math.floor((to - (to % HOUR_MS) - s.from) / s.stepMs)).toBe(s.points - 1)
    expect(s.points).toBeLessThanOrEqual(50)
  })
})

describe('what the commands ask', () => {
  it('a list: open ones of the last day unless stated; an empty env is not an absent one', () => {
    expect(issuesQuery({})).toEqual({ last: '24h', status: 'open' })
    expect(issuesQuery({ since: '7d', status: 'all', service: 'api', env: '' })).toEqual({ last: '7d', status: 'all', service: 'api', env: '' })
    expect(issuesQuery({ from: '2h' }, 7_200_000)).toEqual({ from: '0', to: '7200000', status: 'open' })
    expect(() => issuesQuery({ since: 'soon' })).toThrow(CliSyntaxError)
  })
  it('alerts: arguments over the settings, and none is no change', () => {
    const now = { channelIds: ['c1'], includeLogs: true, env: 'production' }
    expect(changesAlerts({})).toBe(false)
    for (const o of [{ channel: false as const }, { logs: false }, { env: 'x' }, { allEnvs: true }]) expect(changesAlerts(o), JSON.stringify(o)).toBe(true)
    expect(alertsFrom(now, { channel: false, logs: false, allEnvs: true })).toEqual({ channelIds: [], includeLogs: false, env: null })
    expect(() => alertsFrom(now, { env: 'x', allEnvs: true })).toThrow(CliSyntaxError)
  })
})
