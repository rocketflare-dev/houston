import { describe, expect, it } from 'vitest'
import type { Occurrence } from '../../../shared/issues/extract'
import { entriesOf, HeldIssues, HOLD_MS, MAX_AGE_MS, MAX_HELD, MAX_HELD_TOTAL, MAX_HOURS_HELD, MAX_VERSIONS_HELD, OVERDUE_MS, type Held } from './held'

const NOW = Date.parse('2026-12-01T10:30:00Z')
const HOUR = 3_600_000
const occ = (o: Partial<Occurrence> = {}): Occurrence => ({ service: 'api', env: 'production', kind: 'exception', source: 'logs', ts: NOW - 1000, message: 'm', title: 't', fingerprint: 'f', version: 'v1', ...o })
const held = (...list: Partial<Occurrence>[]): Held[] => entriesOf(list.map(occ), NOW).map(({ identity, ...e }) => ({ ...e, id: JSON.stringify(identity) }))

describe('entriesOf', () => {
  it('folds repeats into one entry with the latest text, whatever the order', () => {
    const e = entriesOf([occ({ ts: NOW - 1000, message: 'latest', stack: 's' }), occ({ ts: NOW - 9000, message: 'older', version: 'v0' }), occ({ ts: NOW - 5000, source: 'spans', version: undefined })], NOW)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ count: 3, first: NOW - 9000, unversioned: NOW - 5000, latest: { ts: NOW - 1000, message: 'latest', stack: 's', version: 'v1' } })
    expect([...e[0].versions.keys()].sort()).toEqual(['v0', 'v1'])
    expect([...e[0].hours.values()]).toEqual([{ logs: 2, spans: 1 }])
  })

  it('keeps services and environments apart', () => {
    expect(entriesOf([occ(), occ({ env: 'staging' }), occ({ env: undefined }), occ({ service: 'web' })], NOW)).toHaveLength(4)
  })

  it('clamps the future to now and skips what is over 30 days old', () => {
    const e = entriesOf([occ({ ts: NOW + HOUR }), occ({ ts: NOW - MAX_AGE_MS - 1, fingerprint: 'old' })], NOW)
    expect(e.map((x) => x.latest.ts)).toEqual([NOW])
  })

  it('puts exceptions before logs, then the most frequent, and keeps a bounded number', () => {
    const logs = Array.from({ length: 5 }, () => occ({ kind: 'log', fingerprint: 'log' }))
    const e = entriesOf([...logs, occ({ fingerprint: 'a' }), occ({ fingerprint: 'b' }), occ({ fingerprint: 'b' })], NOW)
    expect(e.map((x) => x.identity.fingerprint)).toEqual(['b', 'a', 'log'])
    expect(entriesOf(Array.from({ length: MAX_HELD + 50 }, (_, i) => occ({ fingerprint: `f${i}` })), NOW)).toHaveLength(MAX_HELD)
  })

  it('keeps the latest versions and hours only', () => {
    const [e] = entriesOf(Array.from({ length: 10 }, (_, i) => occ({ ts: NOW - i * HOUR, version: `v${i}` })), NOW)
    expect([...e.versions.keys()].sort()).toEqual(['v0', 'v1', 'v2'].slice(0, MAX_VERSIONS_HELD))
    expect(e.hours.size).toBe(MAX_HOURS_HELD)
    expect(Math.min(...e.hours.keys())).toBe(NOW - (NOW % HOUR) - (MAX_HOURS_HELD - 1) * HOUR)
  })
})

describe('HeldIssues', () => {
  it('gives a window to the request that opens it, and the others’ errors with it', () => {
    const h = new HeldIssues()
    const mine = h.add('p1', held({}), NOW)!
    expect(mine.wait).toBe(HOLD_MS)
    expect(h.add('p1', held({}, { fingerprint: 'g' }), NOW + 5000)).toBeNull()
    expect(h.add('p2', held({}), NOW)).not.toBeNull()
    expect(h.take(mine.window).map((e) => e.count)).toEqual([2, 1])
    expect(h.take(mine.window)).toEqual([])
    expect(h.add('p1', held({}), NOW + HOLD_MS)).not.toBeNull()
  })

  it('hands an overdue window, whose request was cancelled, to the next one', () => {
    const h = new HeldIssues()
    const first = h.add('p1', held({}), NOW)!
    expect(h.add('p1', held({}), NOW + HOLD_MS + OVERDUE_MS)).toBeNull()
    const second = h.add('p1', held({}), NOW + HOLD_MS + OVERDUE_MS + 1)!
    expect(second.wait).toBe(0)
    expect(h.take(second.window)[0].count).toBe(3)
    expect(h.take(first.window)).toEqual([])
  })

  it('holds a bounded number of issues, a full window still taking exceptions over logs', () => {
    const h = new HeldIssues()
    const logs = (p: string) => held(...Array.from({ length: MAX_HELD }, (_, i): Partial<Occurrence> => ({ kind: 'log', fingerprint: `${p}${i}` })))
    const { window } = h.add('p1', logs('a'), NOW)!
    h.add('p1', held({ kind: 'log', fingerprint: 'one more' }, { fingerprint: 'boom' }), NOW)
    const all = h.take(window)
    expect(all).toHaveLength(MAX_HELD)
    expect(all[0].kind).toBe('exception')

    const windows = Array.from({ length: MAX_HELD_TOTAL / MAX_HELD + 3 }, (_, i) => h.add(`q${i}`, logs('b'), NOW)!.window)
    expect(windows.reduce((n, w) => n + h.take(w).length, 0)).toBe(MAX_HELD_TOTAL)
    expect(h.add('p1', held({}), NOW)!.window.entries.size).toBe(1)
  })
})
