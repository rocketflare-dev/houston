import { describe, expect, it } from 'vitest'
import { formatSql, sqlText, tokenizeSql } from './sql-format.ts'

const fmt = (s: string) => sqlText(formatSql(s)).split('\n')

describe('formatSql', () => {
  it('breaks before the top-level clauses', () => {
    expect(fmt('select id, name from families f where f.id = $1 order by name limit 10')).toEqual(['select id, name', 'from families f', 'where f.id = $1', 'order by name', 'limit 10'])
  })

  it('breaks an update at set and where, indents and / or in conditions', () => {
    expect(fmt('UPDATE user_sessions SET last_seen = now() WHERE id = $1 AND revoked IS NULL')).toEqual(['UPDATE user_sessions', 'SET last_seen = now()', 'WHERE id = $1', '  AND revoked IS NULL'])
  })

  it('keeps join modifiers with their join and puts on conditions below', () => {
    expect(fmt('select * from a left outer join b on a.id = b.a_id and b.x = 1 group by a.id')).toEqual(['select *', 'from a', 'left outer join b', '  on a.id = b.a_id', '  and b.x = 1', 'group by a.id'])
  })

  it('leaves subqueries, between … and and string contents on their line', () => {
    expect(fmt("select * from t where id in (select id from u where n = 'from x') and v between 1 and 2")).toEqual(["select *", 'from t', "where id in (select id from u where n = 'from x')", '  and v between 1 and 2'])
  })

  it('collapses whitespace and keeps a line comment’s line end', () => {
    expect(fmt('select  1 -- one\n   from\n t')).toEqual(['select 1 -- one', 'from t'])
  })

  it('delete from and insert … values', () => {
    expect(fmt('delete from t where a = 1')).toEqual(['delete from t', 'where a = 1'])
    expect(fmt('insert into t (a, b) values ($1, $2) returning id')).toEqual(['insert into t (a, b)', 'values ($1, $2)', 'returning id'])
  })

  it('passes unknown text through', () => {
    expect(sqlText(formatSql('not sql at all ;;'))).toBe('not sql at all ;;')
  })
})

describe('tokenizeSql', () => {
  it('types keywords, identifiers, strings, numbers and params', () => {
    const kinds = tokenizeSql(`SELECT "a" FROM t WHERE x = 'it''s' AND y > 2.5 AND z = $1`).filter((t) => t.kind !== 'space').map((t) => t.kind)
    expect(kinds).toEqual(['keyword', 'ident', 'keyword', 'ident', 'keyword', 'ident', 'punct', 'string', 'keyword', 'ident', 'punct', 'number', 'keyword', 'ident', 'punct', 'param'])
  })

  it('reads to the end of an unclosed string', () => {
    expect(tokenizeSql("select 'abc").map((t) => t.kind)).toEqual(['keyword', 'space', 'string'])
  })
})
