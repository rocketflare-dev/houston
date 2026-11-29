import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { basinDrizzle, explainRows, formatValue, inlineParams, rewriteForBasin, rowsToArrays } from './basin-drizzle'
import { tables } from './tables'

describe('formatValue', () => {
  it('writes typed literals', () => {
    expect(formatValue(null)).toBe('NULL')
    expect(formatValue(undefined)).toBe('NULL')
    expect(formatValue(3.5)).toBe('3.5')
    expect(formatValue(Infinity)).toBe('NULL')
    expect(formatValue(10n)).toBe('10')
    expect(formatValue(true)).toBe('TRUE')
    expect(formatValue(new Date(Date.UTC(2026, 10, 28, 10)))).toBe("TIMESTAMP '2026-11-28T10:00:00.000Z'")
    expect(formatValue(['a', 1])).toBe("make_array('a', 1)")
    expect(formatValue({ a: 1 })).toBe(`'{"a":1}'`)
  })

  it('doubles single quotes and refuses NUL', () => {
    expect(formatValue("it's")).toBe("'it''s'")
    expect(() => formatValue('a\u0000b')).toThrow()
  })
})

describe('inlineParams', () => {
  it('replaces $n outside quotes, $1 never as the start of $10', () => {
    const params = Array.from({ length: 10 }, (_, i) => `v${i + 1}`)
    expect(inlineParams('x = $1 AND y = $10', params)).toBe("x = 'v1' AND y = 'v10'")
    expect(inlineParams(`SELECT '$1' AS "a$1", $2`, ['no', 'yes'])).toBe(`SELECT '$1' AS "a$1", 'yes'`)
  })

  it('keeps doubled quotes inside strings and does not rescan inserted values', () => {
    expect(inlineParams("'it''s $1' || $1", ['$1'])).toBe("'it''s $1' || '$1'")
  })

  it('fails on a missing parameter', () => {
    expect(() => inlineParams('x = $2', ['a'])).toThrow()
  })
})

describe('rewriteForBasin', () => {
  it('emulates OFFSET with a bigger LIMIT and rows to skip', () => {
    expect(rewriteForBasin('select 1 limit 10 offset 5')).toEqual({ sql: 'select 1 limit 15', skipRows: 5 })
    expect(rewriteForBasin('select 1 offset 3')).toEqual({ sql: 'select 1', skipRows: 3 })
  })

  it('caps a trailing LIMIT at HARD_LIMIT and leaves other SQL alone', () => {
    expect(rewriteForBasin('select 1 limit 50000')).toEqual({ sql: 'select 1 limit 10000', skipRows: 0 })
    expect(rewriteForBasin('select 1 limit 20')).toEqual({ sql: 'select 1 limit 20', skipRows: 0 })
  })
})

describe('rowsToArrays', () => {
  it('orders values by the given columns', () => {
    expect(rowsToArrays([{ b: 2, a: 1 }], ['a', 'b'])).toEqual([[1, 2]])
  })
})

describe('explainRows', () => {
  it('splits Basin’s plan into one QUERY PLAN row per line', () => {
    expect(explainRows([{ plan: 'A\n  B' }])).toEqual([{ 'QUERY PLAN': 'A' }, { 'QUERY PLAN': '  B' }])
  })
})

describe('basinDrizzle', () => {
  const t = tables('houston')

  it('sends inlined SQL and maps typed rows from the schema’s column order', async () => {
    const seen: string[] = []
    const db = basinDrizzle(async (q) => (seen.push(q), { rows: [{ service: 'api', project_id: 'p1' }], columns: ['project_id', 'service'] }), t)
    const rows = await db.select({ p: t.logs.projectId, s: t.logs.service }).from(t.logs).where(sql`${t.logs.service} = ${'api'}`).limit(5).offset(0)
    expect(seen[0]).toContain(`"service" = 'api'`)
    expect(seen[0]).toMatch(/limit 5$/)
    expect(rows).toEqual([{ p: 'p1', s: 'api' }])
  })

  it('drops the emulated OFFSET rows', async () => {
    const db = basinDrizzle(async () => ({ rows: [{ s: 'a' }, { s: 'b' }, { s: 'c' }], columns: ['s'] }), t)
    const rows = await db.select({ s: t.logs.service }).from(t.logs).limit(2).offset(1)
    expect(rows).toEqual([{ s: 'b' }, { s: 'c' }])
  })
})
