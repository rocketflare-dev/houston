// GET /api/tail (the WebSocket upgrade) and ingest's forwarding to the Tail object, on the real app.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browser, exporter, signedIn, testEnv, type TestEnv } from './test-app'
import { createKey } from './api-keys'
import { sha256Hex } from './auth-utils'
import collectorLogs from '../../shared/otlp/fixtures/collector-logs.json'
import collectorMetrics from '../../shared/otlp/fixtures/collector-metrics.json'
import sdkTraces from '../../shared/otlp/fixtures/sdk-js-traces.json'

let t: TestEnv
const UPGRADE = { upgrade: 'websocket', connection: 'Upgrade' }

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  t = testEnv()
  t.sqlite.prepare("INSERT INTO projects (id, name, slug, created_at) VALUES ('p1', 'One', 'one', 0)").run()
})
afterEach(() => vi.restoreAllMocks())

describe('GET /api/tail', () => {
  it('needs a session', async () => {
    const res = await browser(t)('/tail?project=one', { headers: UPGRADE })
    expect(res.status).toBe(401)
    expect(t.tail.upgrades).toEqual([])
  })

  it('needs an existing project', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    expect((await b('/tail', { headers: UPGRADE })).status).toBe(400)
    expect((await b('/tail?project=*', { headers: UPGRADE })).status).toBe(400)
    expect((await b('/tail?project=nope', { headers: UPGRADE })).status).toBe(404)
    expect(t.tail.upgrades).toEqual([])
  })

  it('refuses a handshake from another origin', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const res = await b('/tail?project=one', { headers: { ...UPGRADE, origin: 'https://evil.example' } })
    expect(res.status).toBe(403)
    expect(t.tail.upgrades).toEqual([])
  })

  it('is a WebSocket endpoint only', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    expect((await b('/tail?project=one')).status).toBe(426)
  })

  it('hands the upgrade to the project’s object, with the project id and the session hash', async () => {
    const b = await signedIn(t, 'u1', 'a@example.com')
    const res = await b('/tail?project=one', { headers: { ...UPGRADE, origin: 'http://localhost:5299' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ proxied: 'p1' })
    const [{ name, req }] = t.tail.upgrades
    expect(name).toBe('p1')
    expect(req.headers.get('x-tail-project')).toBe('p1')
    expect(req.headers.get('upgrade')).toBe('websocket')
    const sessions = t.sqlite.prepare('SELECT id FROM sessions').all() as { id: string }[]
    expect(sessions.map((s) => s.id)).toContain(req.headers.get('x-tail-session'))
    expect(req.headers.get('x-tail-session')).not.toBe(await sha256Hex(''))
  })
})

describe('ingest → tail', () => {
  // the gate caches per isolate and project, so each test uses its own project
  let n = 0
  async function project(tailing: boolean) {
    const id = `tp${++n}`
    t.sqlite.prepare('INSERT INTO projects (id, name, slug, created_at) VALUES (?, ?, ?, 0)').run(id, id, id)
    if (tailing) t.sqlite.prepare('INSERT INTO tail_state (project_id, tail_until, updated_at) VALUES (?, ?, 0)').run(id, Date.now() + 60_000)
    return { id, key: (await createKey(t.env.DB, id, 'ingest')).key }
  }
  const send = (key: string, path: string, body: unknown) => exporter(t)(path, { headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })

  it('forwards a request’s valid rows in one call while someone is tailing', async () => {
    const p = await project(true)
    expect((await send(p.key, '/v1/logs', collectorLogs)).status).toBe(200)
    expect(t.tail.ingested).toHaveLength(1)
    const [call] = t.tail.ingested
    expect(call).toMatchObject({ name: p.id, signal: 'logs' })
    expect(call.rows).toEqual(t.streams.LOGS.sent.flat())
    await send(p.key, '/v1/traces', sdkTraces)
    expect(t.tail.ingested[1]).toMatchObject({ name: p.id, signal: 'spans' })
  })

  it('forwards nothing while nobody is tailing, and never metrics', async () => {
    const idle = await project(false)
    await send(idle.key, '/v1/logs', collectorLogs)
    const busy = await project(true)
    await send(busy.key, '/v1/metrics', collectorMetrics)
    expect(t.tail.ingested).toEqual([])
    expect(t.streams.LOGS.sent).toHaveLength(1)
  })

  it('a failing tail does not fail or change ingest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const p = await project(true)
    t.tail.fail = true
    const res = await send(p.key, '/v1/logs', collectorLogs)
    expect(res.status).toBe(200)
    expect(t.streams.LOGS.sent).toHaveLength(1)
  })

  it('rows the schema refuses are not forwarded', async () => {
    const p = await project(true)
    const bad = structuredClone(collectorLogs) as { resourceLogs: { scopeLogs: { logRecords: Record<string, unknown>[] }[] }[] }
    const records = bad.resourceLogs[0].scopeLogs[0].logRecords
    records.push({ ...records[0], timeUnixNano: '0', observedTimeUnixNano: '0' })
    await send(p.key, '/v1/logs', bad)
    expect(t.tail.ingested[0].rows).toHaveLength(t.streams.LOGS.sent.flat().length)
  })
})
