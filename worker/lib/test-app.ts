// Test-only: the real Hono app on the node:sqlite D1 stand-in, with a cookie jar per "browser".
import worker, { app } from '../index'
import { d1, migratedDb, type Sqlite } from './test-d1'
import { resetIssues, timer } from './issues/record'
import { resetSqlTexts } from './sql-texts'
import { resetPrices } from './prices/store'
import { randomToken, sha256Hex } from './auth-utils'

/** A stand-in Basin stream binding: keeps what was sent; `fail` makes the next sends throw. */
export type FakeStream = { sent: unknown[][]; fail: boolean; send(rows: unknown[]): Promise<void> }
export const fakeStream = (): FakeStream => ({
  sent: [],
  fail: false,
  async send(rows) {
    if (this.fail) throw new Error('stream unavailable')
    this.sent.push(rows)
  },
})

/** A stand-in Tail namespace: records ingest calls and upgrade requests per object name (node can't answer 101). */
export type FakeTail = {
  ingested: { name: string; signal: string; rows: unknown[] }[]
  upgrades: { name: string; req: Request }[]
  fail: boolean
  getByName(name: string): { ingest(signal: string, rows: unknown[]): Promise<void>; fetch(req: Request): Promise<Response> }
}
export const fakeTail = (): FakeTail => {
  const t: FakeTail = {
    ingested: [],
    upgrades: [],
    fail: false,
    getByName: (name) => ({
      async ingest(signal, rows) {
        if (t.fail) throw new Error('tail unavailable')
        t.ingested.push({ name, signal, rows })
      },
      async fetch(req) {
        t.upgrades.push({ name, req })
        return Response.json({ proxied: name })
      },
    }),
  }
  return t
}

/** A stand-in R2 bucket (get text, put with `etagDoesNotMatch: '*'`): counts the puts; `fail` makes every call throw. */
export type FakeR2 = { objects: Map<string, string>; puts: string[]; fail: boolean; get(key: string): Promise<{ text(): Promise<string> } | null>; put(key: string, value: string | Uint8Array, o?: { onlyIf?: { etagDoesNotMatch?: string } }): Promise<{ key: string } | null> }
export const fakeR2 = (): FakeR2 => ({
  objects: new Map(),
  puts: [],
  fail: false,
  async get(key) {
    if (this.fail) throw new Error('bucket unavailable')
    const v = this.objects.get(key)
    return v === undefined ? null : { text: async () => v }
  },
  async put(key, value, o) {
    this.puts.push(key)
    if (this.fail) throw new Error('bucket unavailable')
    if (o?.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null
    this.objects.set(key, typeof value === 'string' ? value : new TextDecoder().decode(value))
    return { key }
  },
})

export type TestEnv = { sqlite: Sqlite; env: Env; pending: Promise<unknown>[]; streams: { LOGS: FakeStream; SPANS: FakeStream; METRICS: FakeStream }; tail: FakeTail; data: FakeR2 }

/** A fresh isolate on an empty database. Issues are flushed without the wait (set `timer.sleep` to hold them). */
export function testEnv(vars: Partial<Env> = {}): TestEnv {
  resetIssues()
  resetSqlTexts()
  resetPrices()
  timer.sleep = async () => {}
  const sqlite = migratedDb()
  const streams = { LOGS: fakeStream(), SPANS: fakeStream(), METRICS: fakeStream() }
  const tail = fakeTail()
  const data = fakeR2()
  const env = { DB: d1(sqlite), ...streams, TAIL: tail, DATA: data, APP_URL: 'http://localhost:5299', EMAIL_FROM: 'test <t@example.com>', ADMIN_EMAIL: 'root@example.com', RESEND_API_KEY: '', CF_ACCOUNT_ID: 'acct', BASIN_BUCKET: 'bucket', BASIN_NAMESPACE: 'houston', BASIN_SQL_TOKEN: 'token', ...vars } as unknown as Env
  return { sqlite, env, pending: [], streams, tail, data }
}

/** An OTLP exporter: raw requests to the Worker's fetch (so /v1 routing is covered), waiting for work after the response. */
export function exporter(t: TestEnv) {
  const ctx = { waitUntil: (p: Promise<unknown>) => void t.pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  return async (path: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}) => {
    const req = new Request('http://localhost:5299' + path, { method: 'POST', headers: init.headers, body: init.body })
    const res = await worker.fetch(req as Parameters<typeof worker.fetch>[0], t.env, ctx)
    await Promise.all(t.pending.splice(0))
    return res
  }
}

/** A browser: keeps the cookies it is given (any path) between requests, in `jar`. Waits for work scheduled after the response. */
export function browser(t: TestEnv, initialCookie = '') {
  const jar = new Map<string, string>()
  for (const part of initialCookie.split(/;\s*/)) if (part.includes('=')) jar.set(part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1))
  const ctx = { waitUntil: (p: Promise<unknown>) => void t.pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  const request = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...init.headers }
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const res = await app.request(
      'http://localhost:5299/api' + path,
      { method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) },
      t.env,
      ctx,
    )
    for (const set of res.headers.getSetCookie()) {
      const [pair, ...attrs] = set.split(/;\s*/)
      const name = pair.slice(0, pair.indexOf('='))
      const value = pair.slice(pair.indexOf('=') + 1)
      const gone = !value || attrs.some((a) => /^max-age=0$/i.test(a) || (/^expires=/i.test(a) && Date.parse(a.slice(8)) <= Date.now()))
      if (gone) jar.delete(name)
      else jar.set(name, value)
    }
    await Promise.all(t.pending.splice(0))
    return res
  }
  return Object.assign(request, { jar })
}

export const addUser = (t: TestEnv, id: string, email: string, admin = false) =>
  t.sqlite.prepare('INSERT INTO users (id, email, is_admin, created_at) VALUES (?, ?, ?, 0)').run(id, email, admin ? 1 : 0)

/** A browser already signed in as a new user (session row inserted directly). It carries the cookie under both names
 *  (dev's `hs_session`, production's `__Host-hs_session`), so a test may switch APP_URL. */
export async function signedIn(t: TestEnv, id: string, email: string, admin = false) {
  addUser(t, id, email, admin)
  const token = randomToken()
  t.sqlite.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(await sha256Hex(token), id, Date.now() + 86400_000, Date.now())
  return browser(t, `hs_session=${token}; __Host-hs_session=${token}`)
}

/** Stands in for the Basin SQL REST API: records each query, answers with `answer(sql)` (rows, or a Response). */
export function fakeBasin(answer: (sql: string) => Record<string, unknown>[] | Response = () => []) {
  const queries: string[] = []
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const sql = (JSON.parse(String(init?.body)) as { query: string }).query
    queries.push(sql)
    const a = answer(sql)
    if (a instanceof Response) return a
    return Response.json({ success: true, errors: [], result: { rows: a, schema: [], metrics: { bytes_scanned: 1234, files_scanned: 2 } } })
  }
  return { queries, fetch }
}

/** A stand-in KV namespace (get text/json, put with expirationTtl, delete, list by prefix with paging). */
export type FakeKv = { data: Map<string, { value: string; expirationTtl?: number }>; pageSize: number } & Pick<KVNamespace, 'get' | 'put' | 'delete' | 'list'>
export function fakeKv(): FakeKv {
  const data = new Map<string, { value: string; expirationTtl?: number }>()
  const kv = {
    data,
    pageSize: 1000,
    async get(key: string, type?: unknown) {
      const e = data.get(key)
      if (!e) return null
      return type === 'json' || (typeof type === 'object' && (type as { type?: string })?.type === 'json') ? JSON.parse(e.value) : e.value
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      if (opts?.expirationTtl !== undefined && opts.expirationTtl < 60) throw new Error('expirationTtl below 60')
      data.set(key, { value, expirationTtl: opts?.expirationTtl })
    },
    async delete(key: string) {
      data.delete(key)
    },
    async list(opts?: { prefix?: string; cursor?: string }) {
      const names = [...data.keys()].filter((k) => k.startsWith(opts?.prefix ?? '')).sort()
      const start = opts?.cursor ? Number(opts.cursor) : 0
      const page = names.slice(start, start + kv.pageSize)
      const done = start + kv.pageSize >= names.length
      return { keys: page.map((name) => ({ name })), list_complete: done, cursor: done ? undefined : String(start + kv.pageSize), cacheStatus: null }
    },
  }
  return kv as unknown as FakeKv
}

/** Any request to the Worker's own fetch, so that its dispatch is covered (/oauth, /.well-known, /mcp). No cookies. */
export function visitor(t: TestEnv) {
  const ctx = { waitUntil: (p: Promise<unknown>) => void t.pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  return (path: string, init: RequestInit = {}) => worker.fetch(new Request('http://localhost:5299' + path, init) as Parameters<typeof worker.fetch>[0], t.env, ctx)
}
