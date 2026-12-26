import { describe, expect, it } from 'vitest'
import { sqlIdentity } from './sql-identity.ts'

const norm = (sql: string, mysql = false) => sqlIdentity(sql, mysql)?.normalized
const same = (...sql: string[]) => expect(new Set(sql.map((s) => norm(s))).size, sql.join('\n')).toBe(1)
const different = (...sql: string[]) => expect(new Set(sql.map((s) => norm(s))).size, sql.join('\n')).toBe(sql.length)

describe('sqlIdentity: one statement', () => {
  it('whatever its literals, signs included, and however it is spaced or commented', () => {
    same(`select * from t where a = 'x' and b = 5`, `select * from t where a = 'it''s' and b = -1.5e3`, `select *  from t -- why\n where a=$1 and b = $2`)
    same('select * from t limit 5', 'select * from t limit $3')
  })

  it('however long its lists, though the placeholders after them shift', () => {
    same('select * from t where id in ($1) and b = $2', 'select * from t where id in ($1, $2, $3) and b = $4', "select * from t where id IN ('a','b') and b = 1".replace('IN', 'in'))
    same('select 1 where a = any(array[$1, $2])', 'select 1 where a = any(array[$1])')
    same('select 1 where a in ($1::uuid, $2::uuid) and x = $3', 'select 1 where a in ($1::uuid) and x = $2')
    same('select 1 where a in ($1::varchar(10), $2::"public"."kind"[]) and x', 'select 1 where a in ($1) and x')
    same('select 1 where (a, b) in (($1, $2), ($3, $4))', 'select 1 where (a, b) in (($1, $2))')
  })

  it('however many rows it inserts, defaults and expressions among them', () => {
    const tail = ' on conflict ("id") do update set a = excluded.a returning "id"'
    same(`insert into "t" ("id", "a") values ($1, $2)${tail}`, `insert into "t" ("id", "a") values ($1, $2), (default, $3), ($4, null)${tail}`)
    same('insert into t values ($1, now())', 'insert into t values ($1, now()), ($2, now()), ($3, now())')
  })

  it('with other placeholder styles', () => {
    same('select 1 where a in (?, ?) and b = ?', 'select 1 where a in (:a_1, :a_2, :a_3) and b = :b', 'select 1 where a in (@p0) and b = @p1', 'select 1 where a in (%s, %s) and b = %(b)s', 'select 1 where a in (?1, ?2) and b = ?3')
  })
})

describe('sqlIdentity: different statements', () => {
  it('by table, column, operator or shape', () => {
    different('select a from t where b = 1', 'select a from u where b = 1', 'select c from t where b = 1', 'select a from t where b > 1', 'select a from t where b = 1 and c = 2')
    different('select "a" from t', 'select "b" from t')
    different('select a - 1 from t', 'select a from t')
  })

  it('when a list holds more than values, or belongs to a function', () => {
    different('select 1 where a in ($1, b)', 'select 1 where a in ($1, c)', 'select 1 where a in ($1)')
    different('select f($1)', 'select f($1, $2)')
    different('select 1 where a in (select id from t)', 'select 1 where a in (select id from u)')
    different('insert into t values ($1, now())', 'insert into t values ($1, later())')
  })
})

describe('sqlIdentity: the text', () => {
  it('is readable, with no literal in it and its lists as they were', () => {
    expect(sqlIdentity("select a from t where id in ($1, $2) and b = 'secret'")?.text).toBe('select a from t where id in ($1, $2) and b = ?')
    expect(sqlIdentity('select a from t where b = "secret"', true)?.text).not.toContain('secret')
  })

  it('nothing for a text with no statement; bounded for a huge or unclosed one', () => {
    expect(sqlIdentity('  -- only this')).toBeNull()
    expect(sqlIdentity(`select ${'a, '.repeat(100_000)}`)!.text.length).toBeLessThanOrEqual(65_537)
    for (const s of ['values (', 'in (', 'in ($1, ', 'values ($1), (', '"', 'in ($1::', "'"]) expect(() => norm(s)).not.toThrow()
  })
})
