import { describe, expect, it } from 'vitest'
import { CliError } from '../errors.ts'
import { alertsFrom, windowQuery } from './issues.ts'

describe('issues alerts flags', () => {
  const now = { channelIds: ['c1'], includeLogs: true, env: 'production' }
  it('change only what they name', () => {
    expect(alertsFrom(now, {})).toEqual(now)
    expect(alertsFrom(now, { channel: ['c2', 'c3'] })).toEqual({ ...now, channelIds: ['c2', 'c3'] })
    expect(alertsFrom(now, { channel: false })).toEqual({ ...now, channelIds: [] })
    expect(alertsFrom(now, { logs: false, env: 'staging' })).toEqual({ ...now, includeLogs: false, env: 'staging' })
    expect(alertsFrom(now, { allEnvs: true })).toEqual({ ...now, env: null })
  })
  it('refuse contradictions', () => {
    expect(() => alertsFrom(now, { env: 'x', allEnvs: true })).toThrow(CliError)
    expect(() => alertsFrom(now, { env: '' })).toThrow(CliError)
  })
})

describe('windowQuery', () => {
  it('is a day unless stated', () => {
    expect(windowQuery({})).toEqual({ last: '24h' })
    expect(windowQuery({ since: '7d' })).toEqual({ last: '7d' })
    expect(Object.keys(windowQuery({ from: '2h' })).sort()).toEqual(['from', 'to'])
    expect(() => windowQuery({ since: 'soon' })).toThrow(CliError)
  })
})
