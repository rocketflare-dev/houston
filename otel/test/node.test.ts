/**
 * Long-lived processes (Node): `background` hands each flush to the client instead of awaiting it, so `run` (and a
 * Hono request on @hono/node-server) settles before the export; pending exports are bounded, the overflow waits in
 * the backlog; `shutdown` sends the backlog and metrics and awaits what's in flight, with a timeout; the resource
 * names the Node runtime; the disabled instance's `shutdown` is a no-op.
 */
import type { AddressInfo } from 'node:net'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { houstonMiddleware } from '../src/hono.ts'
import { createHouston, disabledHouston, houstonOptionsFromEnv } from '../src/index.ts'
import { withRequest } from '../src/invocations.ts'
import { attrs, OPTIONS, type Post } from './helpers.ts'

/** A fetch whose answers wait until `release()`; every POST is recorded when it starts. */
function heldFetch() {
  const posts: Post[] = []
  let open!: () => void
  let gate = new Promise<void>((resolve) => (open = resolve))
  const fetchImpl: typeof fetch = async (input, init) => {
    posts.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
    await gate
    return new Response('', { status: 200 })
  }
  const release = () => {
    open()
    gate = new Promise<void>((resolve) => (open = resolve))
  }
  const bodies = (signal: string) => posts.filter((p) => p.url.endsWith(`/v1/${signal}`))
  return { fetchImpl, posts, release, bodies }
}

const logBodies = (posts: Post[]) =>
  posts
    .filter((p) => p.url.endsWith('/v1/logs'))
    .flatMap((p) => (p.body as { resourceLogs: { scopeLogs: { logRecords: { body: { stringValue: string } }[] }[] }[] }).resourceLogs[0].scopeLogs[0].logRecords)
    .map((r) => r.body.stringValue)

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('background', () => {
  it('run settles before its export answers', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, fetch: held.fetchImpl })
    let exported = false
    const result = await houston.run(() => {
      houston.log.info('hello')
      return 42
    })
    expect(result).toBe(42)
    expect(held.posts).toHaveLength(1) // started, not answered
    const shutdown = houston.shutdown().then(() => (exported = true))
    await tick()
    expect(exported).toBe(false)
    held.release()
    await shutdown
    expect(exported).toBe(true)
  })

  it('without it, run awaits the export as before', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: held.fetchImpl })
    let settled = false
    const running = houston.run(() => houston.log.info('hello')).then(() => (settled = true))
    await tick()
    expect(settled).toBe(false)
    held.release()
    await running
    expect(settled).toBe(true)
  })

  it('a run with waitUntil still hands its flush there', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, fetch: held.fetchImpl })
    const handed: Promise<unknown>[] = []
    await houston.run(() => houston.log.info('hello'), { waitUntil: (p) => void handed.push(p) })
    expect(handed).toHaveLength(1)
    held.release()
    await Promise.all(handed)
  })

  it('past maxPendingFlushes a run makes no POST; its records go with the next flush', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, maxPendingFlushes: 1, fetch: held.fetchImpl })
    await houston.run(() => houston.log.info('first'))
    await houston.run(() => houston.log.info('second'))
    expect(held.posts).toHaveLength(1)
    held.release()
    await tick()
    await houston.run(() => houston.log.info('third'))
    expect(logBodies(held.posts).sort()).toEqual(['first', 'second', 'third'])
    expect(held.posts).toHaveLength(2)
    held.release()
    await houston.shutdown()
  })

  it('the overflow backlog is capped at maxQueueSize', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, maxPendingFlushes: 1, maxQueueSize: 3, fetch: held.fetchImpl })
    await houston.run(() => houston.log.info('in flight'))
    for (let i = 0; i < 5; i++) await houston.run(() => houston.log.info(`queued ${i}`))
    held.release()
    await tick()
    const flushing = houston.flush()
    held.release()
    await flushing
    expect(logBodies(held.posts).sort()).toEqual(['in flight', 'queued 0', 'queued 1', 'queued 2'])
  })

  it('withRequest with no usable ctx answers before the export', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, fetch: held.fetchImpl })
    const handler = withRequest(houston, () => new Response('ok'))
    const res = await handler(new Request('http://localhost/x'), {}, {} as never)
    expect(await res.text()).toBe('ok')
    expect(held.bodies('traces')).toHaveLength(1)
    held.release()
    await houston.shutdown()
  })

  it('houstonOptionsFromEnv passes background through from the defaults', () => {
    const options = houstonOptionsFromEnv({ HOUSTON_OTLP_ENDPOINT: 'https://houston.example.test', HOUSTON_API_KEY: 'k' }, { background: true })
    expect(options?.background).toBe(true)
  })
})

describe('Hono on @hono/node-server', () => {
  it('answers before the export and sends the SERVER span in the background', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, fetch: held.fetchImpl })
    const app = new Hono()
    app.use('*', houstonMiddleware(houston))
    app.get('/api/orders/:id', (c) => {
      houston.log.info('order read')
      return c.json({ id: c.req.param('id') })
    })
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    try {
      const { port } = server.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${port}/api/orders/7`)
      expect(await res.json()).toEqual({ id: '7' })
      // the response is in while the export is still held
      expect(held.bodies('traces')).toHaveLength(1)
      held.release()
      await houston.shutdown()
      const span = (held.bodies('traces')[0].body as { resourceSpans: { scopeSpans: { spans: { name: string; spanId: string; attributes: never }[] }[] }[] })
        .resourceSpans[0].scopeSpans[0].spans[0]
      expect(span.name).toBe('GET /api/orders/:id')
      expect(attrs(span.attributes)).toMatchObject({ 'http.route': '/api/orders/:id', 'http.response.status_code': 200 })
      const [log] = (held.bodies('logs')[0].body as { resourceLogs: { scopeLogs: { logRecords: { spanId: string }[] }[] }[] }).resourceLogs[0].scopeLogs[0].logRecords
      expect(log.spanId).toBe(span.spanId)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('shutdown', () => {
  it('sends the backlog and the metrics', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, background: true, fetch: held.fetchImpl })
    houston.log.info('outside any run')
    houston.startSpan('GET', { kind: 'server', attributes: { 'http.request.method': 'GET' } }).end()
    const done = houston.shutdown()
    held.release()
    await done
    expect(logBodies(held.posts)).toEqual(['outside any run'])
    expect(held.bodies('metrics')).toHaveLength(1)
  })

  it('gives up after timeoutMs on an export that never answers', async () => {
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, fetch: () => new Promise<Response>(() => {}) })
    await houston.run(() => houston.log.info('stuck'))
    const started = Date.now()
    await houston.shutdown({ timeoutMs: 30 })
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('is idempotent', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, fetch: held.fetchImpl })
    houston.log.info('once')
    const first = houston.shutdown()
    expect(houston.shutdown()).toBe(first)
    held.release()
    await first
    expect(held.posts).toHaveLength(1)
  })

  it('never rejects when exports fail', async () => {
    const houston = createHouston({ ...OPTIONS, background: true, fetch: async () => { throw new TypeError('down') } })
    await houston.run(() => houston.log.info('x'))
    await expect(houston.shutdown()).resolves.toBeUndefined()
  })

  it('is a no-op on the disabled instance', async () => {
    await expect(disabledHouston.shutdown()).resolves.toBeUndefined()
    await expect(createHouston(null).shutdown()).resolves.toBeUndefined()
  })
})

describe('resource', () => {
  it('names the Node runtime, not Workers, outside workerd', async () => {
    const held = heldFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, background: true, fetch: held.fetchImpl })
    houston.log.info('x')
    const done = houston.shutdown()
    held.release()
    await done
    const resource = attrs((held.posts[0].body as { resourceLogs: { resource: { attributes: never } }[] }).resourceLogs[0].resource.attributes)
    expect(resource).toMatchObject({ 'telemetry.sdk.language': 'nodejs', 'process.runtime.name': 'nodejs' })
    expect(resource['cloud.provider']).toBeUndefined()
  })
})
