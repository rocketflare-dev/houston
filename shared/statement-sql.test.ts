import { expect, it } from 'vitest'
import { carriedSql } from './statement-sql.ts'

const span = (id: string, attributes: Record<string, unknown>) => ({ span_id: id, attributes })

it('reads the named span only, without its literals', () => {
  const spans = [span('a', { 'db.query.text': 'select 1' }), span('b', { 'db.statement': "select id from orders where note = 'private'" })]
  expect(carriedSql(spans, { spanId: 'b' })).toBe('select id from orders where note = ?')
  expect(carriedSql(spans, { spanId: 'c' })).toBeNull()
  expect(carriedSql(spans, { spanId: null })).toBeNull()
})

it('reads double quotes by the span’s dialect', () => {
  const attributes = { 'db.query.text': 'select id from orders where note = "private"' }
  expect(carriedSql([span('a', { ...attributes, 'db.system.name': 'mysql' })], { spanId: 'a' })).not.toContain('private')
  expect(carriedSql([span('a', { ...attributes, 'db.system.name': 'postgresql' })], { spanId: 'a' })).toContain('"private"')
})

it('is null for a span that carries a hash or nothing', () => {
  expect(carriedSql([span('a', { 'houston.db.query_hash': 'a'.repeat(32) }), span('b', {})], { spanId: 'a' })).toBeNull()
  expect(carriedSql([span('b', {})], { spanId: 'b' })).toBeNull()
})
