import { describe, expect, it } from 'vitest'
import { querySchema } from './query/ast.ts'
import { ERROR_WHEN, INGEST_MARGIN, isError, scopeBounds } from './signals.ts'

describe('errors', () => {
  it('a log is an error from severity_number 17 (ERROR and FATAL)', () => {
    expect(isError('logs', { severity_number: 17 })).toBe(true)
    expect(isError('logs', { severity_number: 24 })).toBe(true)
    expect(isError('logs', { severity_number: 13 })).toBe(false)
    expect(isError('logs', {})).toBe(false)
  })
  it('a span is an error when its status is ERROR', () => {
    expect(isError('spans', { status: 'ERROR' })).toBe(true)
    expect(isError('spans', { status: 'OK' })).toBe(false)
  })
  it('metrics have no error rule', () => {
    expect(ERROR_WHEN.metrics).toBeNull()
    expect(isError('metrics', { status: 'ERROR' })).toBe(false)
  })
  it('each rule is a valid filter of its signal', () => {
    for (const signal of ['logs', 'spans'] as const) expect(querySchema.safeParse({ signal, timeRange: { last: '1h' }, filters: [ERROR_WHEN[signal]] }).success).toBe(true)
  })
})

describe('scopeBounds', () => {
  const w = { from: 1_000_000_000, to: 1_000_600_000 }
  it('bounds the projects, the ts window and the __ingest_ts margin', () => {
    expect(scopeBounds(['p1', 'p2'], w, w.to)).toEqual([
      { column: 'project_id', op: 'in', value: ['p1', 'p2'] },
      { column: 'ts', op: 'gte', value: w.from },
      { column: 'ts', op: 'lt', value: w.to },
      { column: '__ingest_ts', op: 'gte', value: w.from - INGEST_MARGIN.beforeMs },
    ])
  })
  it('adds the upper __ingest_ts bound once it is in the past', () => {
    const upper = { column: '__ingest_ts', op: 'lt', value: w.to + INGEST_MARGIN.afterMs }
    expect(scopeBounds(['p1'], w, w.to + INGEST_MARGIN.afterMs)).not.toContainEqual(upper)
    expect(scopeBounds(['p1'], w, w.to + INGEST_MARGIN.afterMs + 1)).toContainEqual(upper)
  })
  it('keeps an empty project list empty (matches nothing)', () => {
    expect(scopeBounds([], w, w.to)[0]).toEqual({ column: 'project_id', op: 'in', value: [] })
  })
})
