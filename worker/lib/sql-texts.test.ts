import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKey } from './api-keys'
import { MAX_PER_REQUEST, MAX_TEXT_BYTES, resetSqlTexts } from './sql-texts'
import { exporter, signedIn, testEnv, type TestEnv } from './test-app'

let t: TestEnv
let key: string
let otherKey: string
const HASH = /^[0-9a-f]{32}$/
const SECRET = 'hunter2secret'

async function setup(vars: Partial<Env> = {}) {
  t = testEnv(vars)
  for (const [id, slug] of [['p1', 'one'], ['p2', 'two']]) t.sqlite.prepare('INSERT INTO projects (id, name, slug, created_at) VALUES (?, ?, ?, 0)').run(id, slug, slug)
  key = (await createKey(t.env.DB, 'p1', 'ingest')).key
  otherKey = (await createKey(t.env.DB, 'p2', 'ingest')).key
}
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  await setup()
})
afterEach(() => vi.restoreAllMocks())

type Attrs = Record<string, unknown>
const sql = (text: unknown, more: Attrs = {}): Attrs => ({ 'db.system.name': 'postgresql', 'db.query.text': text, ...more })
/** Posts one span per attribute set. */
function send(spans: Attrs[], k = key) {
  const value = (v: unknown) => (typeof v === 'number' ? { intValue: v } : { stringValue: v })
  const body = {
    resourceSpans: [{ scopeSpans: [{ spans: spans.map((a, i) => ({ traceId: '1'.repeat(32), spanId: (i + 1).toString(16).padStart(16, '0'), name: 'q', kind: 3, startTimeUnixNano: '1700000000000000000', endTimeUnixNano: '1700000000001000000', attributes: Object.entries(a).map(([key, v]) => ({ key, value: value(v) })) })) }] }],
  }
  return exporter(t)('/v1/traces', { headers: { 'content-type': 'application/json', authorization: `Bearer ${k}` }, body: JSON.stringify(body) })
}
const attributes = () => (t.streams.SPANS.sent.flat() as { attributes: Attrs }[]).map((r) => r.attributes)
const hashes = () => attributes().map((a) => a['houston.db.query_hash'])

describe('SQL at ingest', () => {
  it('leaves the span for R2: the stream and the tail get the hash, R2 the text without its literals', async () => {
    t.sqlite.prepare("INSERT INTO tail_state (project_id, tail_until, updated_at) VALUES ('p1', ?, 0)").run(Date.now() + 60_000)
    expect((await send([sql(`select * from users where email = '${SECRET}' and id in (1, 2)`)])).status).toBe(200)
    const [a] = attributes()
    expect(a['houston.db.query_hash']).toMatch(HASH)
    expect(a).not.toHaveProperty(['db.query.text'])
    expect(t.tail.ingested.flatMap((i) => i.rows)).toEqual(t.streams.SPANS.sent.flat())
    expect([...t.data.objects]).toEqual([[`sql/p1/${a['houston.db.query_hash']}`, 'select * from users where email = ? and id in (?, ?)']])
  })

  it('takes the older db.statement too, and wins over a hash the sender made up', async () => {
    await send([{ 'db.system': 'postgresql', 'db.statement': 'select 1' }, sql('select 2', { 'db.statement': 'select 2', 'houston.db.query_hash': 'theirs' })])
    expect(new Set(hashes()).size).toBe(1)
    expect(hashes()[0]).toMatch(HASH)
    expect(JSON.stringify(attributes())).not.toContain('select')
  })

  it('leaves alone what isn’t a statement: another type, empty, or another query language', async () => {
    const sent = [sql(5), sql(''), { 'db.system.name': 'redis', 'db.query.text': 'SET user:1 v' }, { a: 'b' }]
    await send(sent)
    expect(attributes()).toEqual(sent)
    expect(t.data.puts).toEqual([])
  })

  it('writes a statement once, across requests and list lengths; a new isolate keeps the first text', async () => {
    await send([sql('select * from t where id in (1, 2)'), sql('select * from t where id in (3)')])
    await send([sql('select * from t where id in (4, 5, 6)')])
    expect(new Set(hashes()).size).toBe(1)
    expect(t.data.puts).toHaveLength(1)
    const before = [...t.data.objects]
    resetSqlTexts()
    await send([sql('select * from t where id in (7)')])
    expect([...t.data.objects]).toEqual(before)
    await send([sql('select * from t where id in (7)')], otherKey)
    expect([...t.data.objects.keys()].map((k) => k.split('/')[1])).toEqual(['p1', 'p2'])
  })

  it('a failed put changes nothing in the answer, is logged, and is tried again with the next arrival', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.data.fail = true
    const res = await send([sql('select 1')])
    expect([res.status, await res.json()]).toEqual([200, {}])
    expect(attributes()).toHaveLength(1)
    expect(errors).toHaveBeenCalled()
    t.data.fail = false
    await send([sql('select 1')])
    expect(t.data.objects.size).toBe(1)
  })

  it('without the bucket: the text stays in the span, beside the hash', async () => {
    await setup({ DATA: undefined })
    const res = await send([sql('select 1')])
    expect([res.status, await res.json()]).toEqual([200, {}])
    expect(attributes()[0]).toMatchObject({ 'db.query.text': 'select 1', 'houston.db.query_hash': expect.stringMatching(HASH) })
  })

  it('stores nothing when the send failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    t.streams.SPANS.fail = true
    await send([sql('select 1')])
    expect(t.data.puts).toEqual([])
  })

  it('caps the new texts of a request, and gets to the rest later', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const many = Array.from({ length: MAX_PER_REQUEST + 5 }, (_, i) => sql(`select c${i} from t`))
    await send(many)
    expect(t.data.puts).toHaveLength(MAX_PER_REQUEST)
    await send(many)
    expect(t.data.objects.size).toBe(MAX_PER_REQUEST + 5)
  })

  it('caps one text in bytes, on a character', async () => {
    await send([sql(`select ${'"é€", '.repeat(12_000)}`)])
    const [text] = t.data.objects.values()
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_TEXT_BYTES)
    expect(text).not.toContain('\ufffd')
    expect(text.endsWith('…')).toBe(true)
  })
})

describe('GET /api/db/statements/:hash', () => {
  const get = async (path: string) => (await signedIn(t, 'u' + path.length + Math.random(), `${Math.random()}@example.com`))(path)

  it('answers with the text, for the project that sent it only', async () => {
    await send([sql('select a from t where b = 1')])
    const hash = String(hashes()[0])
    const res = await get(`/db/statements/${hash}?project=one`)
    expect([res.status, await res.json()]).toEqual([200, { hash, text: 'select a from t where b = ?' }])
    expect(res.headers.get('cache-control')).toMatch(/^private/)
    const other = await get(`/db/statements/${hash}?project=two`)
    expect([other.status, await other.json()]).toEqual([404, { error: 'not_found' }])
  })

  it('needs a session, one existing project, and a hash', async () => {
    const hash = 'a'.repeat(32)
    const { app } = await import('../index')
    expect((await app.request(`/api/db/statements/${hash}?project=one`, {}, t.env)).status).toBe(401)
    expect((await get(`/db/statements/${hash}`)).status).toBe(400)
    expect((await get(`/db/statements/${hash}?project=*`)).status).toBe(400)
    expect((await get(`/db/statements/${hash}?project=nope`)).status).toBe(404)
    for (const bad of ['abc', 'g'.repeat(32), `${hash}0`, '..%2Fp2%2Fx']) {
      const res = await get(`/db/statements/${bad}?project=one`)
      expect([res.status, await res.json()]).toEqual([400, { error: 'invalid_hash' }])
    }
  })

  it('503 without the bucket', async () => {
    await setup({ DATA: undefined })
    const res = await get(`/db/statements/${'a'.repeat(32)}?project=one`)
    expect([res.status, await res.json()]).toEqual([503, { error: 'sql_not_stored' }])
  })
})
