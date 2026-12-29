import { expect, it } from 'vitest'
import type { DbStatement } from './db-insights.ts'
import { carriedSql, noStatementText, statementAnswer, type ApiRequest } from './statement-sql.ts'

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

const id = 'a'.repeat(32)
const statement = { id, idKind: 'hash', traces: { slowest: { traceId: 't1', spanId: 'b', ts: '2026-12-01T00:00:00Z' } } } as DbStatement
const numbers = { queries: [statement], candidates: [{ id }, { id: 'other' }], meta: { ms: 1 } }
const failure = (status: number, code: string) => Object.assign(new Error(code), { status, code })
/** Answers by path; an Error is thrown, as a client throws a refusal. */
const api = (answers: Record<string, unknown>) => {
  const asked: string[] = []
  const request = (async (_method: string, path: string, o: { query: Record<string, string> }) => {
    asked.push(`${path}?${new URLSearchParams(o.query)}`)
    const a = answers[path]
    if (a instanceof Error) throw a
    return a
  }) as ApiRequest
  return { asked, get: (of = id) => statementAnswer(request, { project: 'shop', id: of, range: { last: '24h' } }) }
}
const QUERIES = '/api/db/queries'
const STORED = `/api/db/statements/${id}`
const missing = failure(404, 'not_found')

it('answers with the stored text, and asks no trace for it', async () => {
  const a = api({ [QUERIES]: numbers, [STORED]: { hash: id, text: 'select 1' } })
  expect((await a.get()).answer).toEqual({ id, hash: id, text: 'select 1', statement, candidates: [{ id }], meta: { ms: 1 } })
  expect(a.asked).toEqual([`${QUERIES}?project=shop&last=24h`, `${STORED}?project=shop`])
})

it('else with what the slowest span carries, or no text', async () => {
  const spans = [span('b', { 'db.query.text': 'select 2' })]
  for (const code of ['not_found', 'sql_not_stored']) expect((await api({ [QUERIES]: numbers, [STORED]: failure(404, code), '/api/traces/t1': { spans } }).get()).answer?.text).toMatch(/^select/)
  expect((await api({ [QUERIES]: numbers, [STORED]: missing, '/api/traces/t1': failure(503, 'unavailable') }).get()).answer).toMatchObject({ text: null, statement })
})

it('answers with the text alone when the numbers can’t be had, and fails as they did without it', async () => {
  for (const down of [failure(0, 'network'), failure(429, 'rate_limited'), failure(503, 'unavailable')]) {
    expect(await api({ [QUERIES]: down, [STORED]: { text: 'select 1' } }).get()).toEqual({ answer: { id, hash: id, text: 'select 1', statement: null, candidates: [], meta: null }, stats: down })
    await expect(api({ [QUERIES]: down, [STORED]: missing }).get()).rejects.toBe(down)
  }
})

it('passes on any other failure', async () => {
  const refused = failure(400, 'invalid_window')
  await expect(api({ [QUERIES]: refused }).get()).rejects.toBe(refused)
  await expect(api({ [QUERIES]: new TypeError('bug') }).get()).rejects.toThrow('bug')
  await expect(api({ [QUERIES]: numbers, [STORED]: failure(500, 'x') }).get()).rejects.toThrow('x')
})

it('is null when there is neither, and asks no SQL for a span name', async () => {
  const none = { queries: [], candidates: [], meta: {} }
  expect((await api({ [QUERIES]: none, [STORED]: missing }).get()).answer).toBeNull()
  const name = `name-${'c'.repeat(16)}`
  const a = api({ [QUERIES]: none })
  expect((await a.get(name)).answer).toBeNull()
  expect(a.asked).toHaveLength(1)
  expect(noStatementText(name)).not.toBe(noStatementText(id).replace(id, name))
})
