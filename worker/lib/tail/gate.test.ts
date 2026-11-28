import { beforeEach, describe, expect, it, vi } from 'vitest'
import { d1, migratedDb, type Sqlite } from '../test-d1'
import { fakeTail } from '../test-app'
import { forwardToTail, GATE_CACHE_MS, planTail, setTailUntil, TAIL_LINGER_MS, TAIL_REFRESH_MS, TAIL_TTL_MS, tailGate } from './gate'

let sqlite: Sqlite
let db: ReturnType<typeof d1>
const NOW = 1_000_000

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  sqlite = migratedDb()
  db = d1(sqlite)
  sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0), ('p2', 'Two', 'two', 0)").run()
})

/** Counts the tail_state lookups that reach the database. */
function counting() {
  let n = 0
  const counted = { prepare: (sql: string) => (sql.startsWith('SELECT tail_until') && n++, db.prepare(sql)) }
  return { db: counted as unknown as D1Database, lookups: () => n }
}

describe('tailGate', () => {
  it('open while tail_until is in the future, per project', async () => {
    const gate = tailGate()
    await setTailUntil(db as unknown as D1Database, 'p1', NOW + 60_000, NOW)
    expect(await gate(db as unknown as D1Database, 'p1', NOW)).toBe(true)
    expect(await gate(db as unknown as D1Database, 'p2', NOW)).toBe(false)
  })

  it('reads D1 at most once per cache period per project, and sees changes after it', async () => {
    const gate = tailGate()
    const c = counting()
    expect(await gate(c.db, 'p1', NOW)).toBe(false)
    await setTailUntil(c.db, 'p1', NOW + 60_000, NOW)
    expect(await gate(c.db, 'p1', NOW + GATE_CACHE_MS - 1)).toBe(false)
    expect(c.lookups()).toBe(1)
    expect(await gate(c.db, 'p1', NOW + GATE_CACHE_MS)).toBe(true)
    expect(c.lookups()).toBe(2)
  })

  it('a cached open gate still closes when tail_until passes', async () => {
    const gate = tailGate()
    await setTailUntil(db as unknown as D1Database, 'p1', NOW + 5000, NOW)
    expect(await gate(db as unknown as D1Database, 'p1', NOW)).toBe(true)
    expect(await gate(db as unknown as D1Database, 'p1', NOW + 5000)).toBe(false)
  })

  it('cleared (0) closes it', async () => {
    const gate = tailGate()
    await setTailUntil(db as unknown as D1Database, 'p1', NOW + 60_000, NOW)
    await setTailUntil(db as unknown as D1Database, 'p1', 0, NOW)
    expect(await gate(db as unknown as D1Database, 'p1', NOW)).toBe(false)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM tail_state').get()).toEqual({ n: 1 })
  })

  it('concurrent requests share one lookup', async () => {
    const gate = tailGate()
    const c = counting()
    await Promise.all([gate(c.db, 'p1', NOW), gate(c.db, 'p1', NOW), gate(c.db, 'p1', NOW)])
    expect(c.lookups()).toBe(1)
  })

  it('a failing lookup is "not tailing", cached, and does not throw', async () => {
    const gate = tailGate()
    let n = 0
    const broken = { prepare: () => (n++, { bind: () => ({ first: () => Promise.reject(new Error('d1 down')) }) }) } as unknown as D1Database
    expect(await gate(broken, 'p1', NOW)).toBe(false)
    expect(await gate(broken, 'p1', NOW + 1)).toBe(false)
    expect(n).toBe(1)
  })
})

describe('forwardToTail', () => {
  const rows = [{ project_id: 'p1', body: 'x' }]
  const open = async () => true
  const shut = async () => false

  it('sends one call per request to the project’s object, logs as logs and traces as spans', async () => {
    const tail = fakeTail()
    const env = { DB: db as unknown as D1Database, TAIL: tail }
    expect(await forwardToTail(env, 'p1', 'logs', rows, open)).toBe(true)
    expect(await forwardToTail(env, 'p1', 'traces', rows, open)).toBe(true)
    expect(tail.ingested).toEqual([
      { name: 'p1', signal: 'logs', rows },
      { name: 'p1', signal: 'spans', rows },
    ])
  })

  it('nothing while nobody is tailing, for metrics, or for no rows', async () => {
    const tail = fakeTail()
    const env = { DB: db as unknown as D1Database, TAIL: tail }
    expect(await forwardToTail(env, 'p1', 'logs', rows, shut)).toBe(false)
    expect(await forwardToTail(env, 'p1', 'metrics', rows, open)).toBe(false)
    expect(await forwardToTail(env, 'p1', 'logs', [], open)).toBe(false)
    expect(tail.ingested).toEqual([])
  })

  it('never throws: a failing object or gate is logged', async () => {
    const tail = fakeTail()
    tail.fail = true
    const env = { DB: db as unknown as D1Database, TAIL: tail }
    await expect(forwardToTail(env, 'p1', 'logs', rows, open)).resolves.toBe(false)
    await expect(forwardToTail(env, 'p1', 'logs', rows, () => Promise.reject(new Error('x')))).resolves.toBe(false)
  })
})

describe('planTail', () => {
  it('sockets open: tail_until a TTL ahead, the alarm back in a refresh, any linger over', () => {
    expect(planTail(2, null, NOW)).toEqual({ tailUntil: NOW + TAIL_TTL_MS, alarmAt: NOW + TAIL_REFRESH_MS, lingerUntil: null })
    // someone came back during the linger
    expect(planTail(1, NOW + 60_000, NOW)).toEqual({ tailUntil: NOW + TAIL_TTL_MS, alarmAt: NOW + TAIL_REFRESH_MS, lingerUntil: null })
  })

  it('the last socket closing starts the linger: tail_until at its end, the alarm still running', () => {
    const end = NOW + TAIL_LINGER_MS
    expect(planTail(0, null, NOW, true)).toEqual({ tailUntil: end, alarmAt: NOW + TAIL_REFRESH_MS, lingerUntil: end })
  })

  it('alarms during the linger keep its end; the last one lands on it', () => {
    const end = NOW + TAIL_LINGER_MS
    expect(planTail(0, end, NOW + 60_000)).toEqual({ tailUntil: end, alarmAt: NOW + 60_000 + TAIL_REFRESH_MS, lingerUntil: end })
    expect(planTail(0, end, end - 10_000).alarmAt).toBe(end)
    // another close during the linger doesn't extend it
    expect(planTail(0, end, NOW + 60_000, true).lingerUntil).toBe(end)
  })

  it('when the linger is over: the flag cleared, no alarm', () => {
    const end = NOW + TAIL_LINGER_MS
    expect(planTail(0, end, end)).toEqual({ tailUntil: 0, alarmAt: null, lingerUntil: null })
    // an alarm with no sockets and no linger (nothing to linger for) clears too
    expect(planTail(0, null, NOW)).toEqual({ tailUntil: 0, alarmAt: null, lingerUntil: null })
  })
})
