// Test-only: the real Hono app on the node:sqlite D1 stand-in, with a cookie jar per "browser".
import worker, { app } from '../index'
import { d1, migratedDb, type Sqlite } from './test-d1'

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

export type TestEnv = { sqlite: Sqlite; env: Env; pending: Promise<unknown>[]; streams: { LOGS: FakeStream; SPANS: FakeStream; METRICS: FakeStream } }

export function testEnv(vars: Partial<Env> = {}): TestEnv {
  const sqlite = migratedDb()
  const streams = { LOGS: fakeStream(), SPANS: fakeStream(), METRICS: fakeStream() }
  const env = { DB: d1(sqlite), ...streams, APP_URL: 'http://localhost:5299', EMAIL_FROM: 'test <t@example.com>', ADMIN_EMAIL: 'root@example.com', RESEND_API_KEY: '', ...vars } as unknown as Env
  return { sqlite, env, pending: [], streams }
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

/** A browser: keeps the session cookie between requests. Waits for work scheduled after the response. */
export function browser(t: TestEnv) {
  let cookie = ''
  const ctx = { waitUntil: (p: Promise<unknown>) => void t.pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
  return async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (cookie) headers.cookie = cookie
    const res = await app.request(
      'http://localhost:5299/api' + path,
      { method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) },
      t.env,
      ctx,
    )
    const set = res.headers.get('set-cookie')?.match(/hs_session=([^;]*)/)
    if (set) cookie = set[1] ? `hs_session=${set[1]}` : ''
    await Promise.all(t.pending.splice(0))
    return res
  }
}

export const addUser = (t: TestEnv, id: string, email: string, admin = false) =>
  t.sqlite.prepare('INSERT INTO users (id, email, is_admin, created_at) VALUES (?, ?, ?, 0)').run(id, email, admin ? 1 : 0)
