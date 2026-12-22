/**
 * The Hono middleware against a real Hono app: one SERVER span per request with method, route,
 * status and duration; a thrown error is an ERROR span plus an error log correlated with it; logs
 * in a handler carry the span's ids; the flush goes to waitUntil; a failing export or waitUntil
 * never changes the response; a disabled instance is a pass-through.
 */
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { describe, expect, it } from 'vitest'
import { houstonMiddleware } from '../src/hono.ts'
import { createHouston, type Houston } from '../src/index.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

function appWith(houston: Houston, options?: Parameters<typeof houstonMiddleware>[1]) {
  const app = new Hono()
  app.use('*', houstonMiddleware(houston, options))
  app.use('/api/*', async (_c, next) => next())
  app.get('/api/posts/:id', c => {
    houston.log.info('reading a post', { id: c.req.param('id') })
    return c.json({ id: c.req.param('id') })
  })
  app.get('/api/broken', () => {
    throw new Error('database on fire')
  })
  app.get('/api/teapot', () => {
    throw new HTTPException(418, { message: 'short and stout' })
  })
  app.onError((err, c) =>
    c.json({ error: err.message }, err instanceof HTTPException ? err.status : 500)
  )
  return app
}

function executionContext() {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil: (p: Promise<unknown>) => void pending.push(p),
      passThroughOnException() {},
      props: {},
    } as unknown as Parameters<ReturnType<typeof appWith>['request']>[3],
    pending,
    settle: () => Promise.all(pending),
  }
}

describe('houstonMiddleware', () => {
  it('records a SERVER span with method, route, status and duration, flushed in waitUntil', async () => {
    const rec = recordingFetch()
    const app = appWith(createHouston({ ...OPTIONS, fetch: rec.fetchImpl }))
    const { ctx, settle, pending } = executionContext()
    const res = await app.request('https://api.example.test/api/posts/7', {}, {}, ctx)
    expect(res.status).toBe(200)
    expect(pending).toHaveLength(1)
    await settle()

    const [span] = rec.spans()
    expect(span.name).toBe('GET /api/posts/:id')
    expect(span.kind).toBe(2)
    expect(span.status.code).toBe(0)
    expect(attrs(span.attributes)).toMatchObject({
      'http.request.method': 'GET',
      'http.route': '/api/posts/:id',
      'http.response.status_code': 200,
      'url.path': '/api/posts/7',
      'url.scheme': 'https',
      'server.address': 'api.example.test',
    })
    expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano))

    const [log] = rec.logs()
    expect(log.body?.stringValue).toBe('reading a post')
    expect(log.traceId).toBe(span.traceId)
    expect(log.spanId).toBe(span.spanId)
  })

  it('a thrown error is an ERROR span with the exception, and one correlated error log', async () => {
    const rec = recordingFetch()
    const app = appWith(createHouston({ ...OPTIONS, fetch: rec.fetchImpl }))
    const res = await app.request('/api/broken')
    expect(res.status).toBe(500)

    const [span] = rec.spans()
    expect(span.name).toBe('GET /api/broken')
    expect(span.status).toEqual({ code: 2, message: 'database on fire' })
    expect(attrs(span.attributes)['http.response.status_code']).toBe(500)
    expect(span.events.map(e => e.name)).toEqual(['exception'])

    const [log] = rec.logs()
    expect(log.severityText).toBe('ERROR')
    expect(log.traceId).toBe(span.traceId)
    expect(attrs(log.attributes)).toMatchObject({
      'exception.message': 'database on fire',
      'http.route': '/api/broken',
    })
  })

  it('a 4xx keeps the span UNSET and logs nothing; logErrors:false leaves logging to onError', async () => {
    const rec = recordingFetch()
    const app = appWith(createHouston({ ...OPTIONS, fetch: rec.fetchImpl }), { logErrors: false })
    expect((await app.request('/api/teapot')).status).toBe(418)
    expect((await app.request('/api/broken')).status).toBe(500)
    const [teapot, broken] = rec.spans()
    expect(teapot.status.code).toBe(0)
    expect(broken.status.code).toBe(2)
    expect(rec.logs()).toHaveLength(0)
  })

  it('a request a middleware refuses still names its route', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const app = new Hono()
    app.use('*', houstonMiddleware(houston))
    app.get(
      '/api/items/:id',
      async (c, next) => (c.req.param('id') === 'bad' ? c.json({ error: 'bad id' }, 400) : next()),
      c => c.json({ ok: true })
    )
    expect((await app.request('/api/items/bad')).status).toBe(400)
    const [span] = rec.spans()
    expect(span.name).toBe('GET /api/items/:id')
    expect(attrs(span.attributes)['http.route']).toBe('/api/items/:id')
  })

  it('an unmatched path has no http.route', async () => {
    const rec = recordingFetch()
    const app = appWith(createHouston({ ...OPTIONS, fetch: rec.fetchImpl }))
    expect((await app.request('/api/nothing-here')).status).toBe(404)
    const [span] = rec.spans()
    expect(span.name).toBe('GET')
    expect(attrs(span.attributes)['http.route']).toBeUndefined()
    expect(attrs(span.attributes)['http.response.status_code']).toBe(404)
  })

  it('continues an incoming traceparent and adds the caller attributes', async () => {
    const rec = recordingFetch()
    const app = appWith(createHouston({ ...OPTIONS, fetch: rec.fetchImpl }), {
      attributes: c => ({ 'http.request.id': c.req.header('x-request-id') }),
    })
    await app.request('/api/posts/1', {
      headers: {
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        'x-request-id': 'req-1',
      },
    })
    const [span] = rec.spans()
    expect(span.traceId).toBe('0af7651916cd43dd8448eb211c80319c')
    expect(span.parentSpanId).toBe('b7ad6b7169203331')
    expect(attrs(span.attributes)['http.request.id']).toBe('req-1')
  })

  it('a failing export never changes the response', async () => {
    const rec = recordingFetch({ fail: true })
    const app = appWith(createHouston({ ...OPTIONS, fetch: rec.fetchImpl }))
    const { ctx, settle } = executionContext()
    const res = await app.request('/api/posts/2', {}, {}, ctx)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: '2' })
    await expect(settle()).resolves.toBeDefined()
    expect(rec.posts.length).toBeGreaterThan(0)
  })

  it('an ORM error’s bound values never reach the span or the error log', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const app = new Hono()
    app.use('*', houstonMiddleware(houston))
    app.get('/api/q', () => {
      throw new Error('Failed query: select $1\nparams: sk_live_hono_probe_5521')
    })
    app.onError((_err, c) => c.json({ error: 'internal' }, 500))
    expect((await app.request('/api/q')).status).toBe(500)
    expect(rec.spans()[0].status).toEqual({ code: 2, message: 'Failed query: select $1' })
    expect(rec.logs()).toHaveLength(1)
    expect(JSON.stringify(rec.posts)).not.toContain('sk_live_hono_probe_5521')
  })

  it('a disabled instance or an ignored request is a pass-through', async () => {
    const rec = recordingFetch()
    const off = appWith(createHouston(null))
    expect((await off.request('/api/posts/3')).status).toBe(200)
    const ignored = appWith(createHouston({ ...OPTIONS, fetch: rec.fetchImpl }), {
      ignore: c => c.req.path.startsWith('/api/posts'),
    })
    expect((await ignored.request('/api/posts/3')).status).toBe(200)
    expect(rec.posts).toHaveLength(0)
  })
})
