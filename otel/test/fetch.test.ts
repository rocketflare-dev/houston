/**
 * `./fetch`: a CLIENT span per outbound call under the active span (none without one), with no userinfo, query,
 * fragment, header or body in the payload and id-looking path segments redacted; status and error mapping;
 * `traceparent` only to listed hosts; the `http.client.request.duration` metric's attributes; houston's own exports
 * never traced through a patched global fetch; the disabled instance leaves fetch untouched.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { instrumentFetch, redactUrlPath, tracedFetch } from '../src/fetch.ts'
import { createHouston, type Houston } from '../src/index.ts'
import type { OtlpMetricsRequest } from '../src/otlp.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

/** An outbound fetch that records what it was asked and answers `status` (or throws `error`). */
function upstream(options: { status?: number; error?: Error } = {}) {
  const calls: { url: string; headers: Headers }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined
    calls.push({ url: String(request?.url ?? input), headers: new Headers(init?.headers ?? request?.headers) })
    if (options.error) throw options.error
    return new Response('{"secret":"body_value_1618"}', { status: options.status ?? 200 })
  }
  return { fetchImpl, calls }
}

async function traced(houston: Houston, fn: () => Promise<unknown>) {
  await houston.run(() => houston.span('request', () => fn().catch(() => {})))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('tracedFetch', () => {
  it('makes a CLIENT span named METHOD host under the active span', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const up = upstream()
    const f = tracedFetch(houston, up.fetchImpl)
    await traced(houston, () => f('https://api.example.com:8443/v1/charges', { method: 'post' }))
    const [client, parent] = rec.spans()
    expect(client).toMatchObject({ name: 'POST api.example.com', kind: 3, parentSpanId: parent.spanId })
    expect(attrs(client.attributes)).toEqual({
      'http.request.method': 'POST',
      'server.address': 'api.example.com',
      'server.port': 8443,
      'url.scheme': 'https',
      'url.full': 'https://api.example.com:8443/v1/charges',
      'http.response.status_code': 200,
    })
  })

  it('names the span by the route template when given one', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const f = tracedFetch(houston, upstream().fetchImpl, { route: (url) => (url.pathname.startsWith('/v1/charges/') ? '/v1/charges/{id}' : undefined) })
    await traced(houston, () => f(new Request('https://api.example.com/v1/charges/ch_1')))
    const [client] = rec.spans()
    expect(client.name).toBe('GET /v1/charges/{id}')
    expect(attrs(client.attributes)['url.template']).toBe('/v1/charges/{id}')
  })

  it('never sends userinfo, query, fragment, headers, body or id-looking path segments', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const f = tracedFetch(houston, upstream().fetchImpl)
    await traced(houston, () =>
      f('https://user:pw_secret_3141@api.example.com/users/someone@example.com/orders/12345/9f1c2e3a-0b4d-4e5f-8a9b-0c1d2e3f4a5b?token=sk_live_query_2718#frag_secret', {
        headers: { authorization: 'Bearer sk_live_header_1414', cookie: 'sid=cookie_secret_1732' },
        method: 'POST',
        body: 'body_secret_1123',
      }),
    )
    await houston.flush()
    const payload = JSON.stringify(rec.posts)
    for (const secret of ['pw_secret_3141', 'sk_live_query_2718', 'frag_secret', 'sk_live_header_1414', 'cookie_secret_1732', 'body_secret_1123', 'body_value_1618', 'someone@example.com', '12345', '9f1c2e3a']) {
      expect(payload).not.toContain(secret)
    }
    expect(attrs(rec.spans()[0].attributes)['url.full']).toBe('https://api.example.com/users/{id}/orders/{id}/{id}')
  })

  it('redactPath: false keeps the path, still without query', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const f = tracedFetch(houston, upstream().fetchImpl, { redactPath: false })
    await traced(houston, () => f('https://api.example.com/orders/12345?x=1'))
    expect(attrs(rec.spans()[0].attributes)['url.full']).toBe('https://api.example.com/orders/12345')
  })

  it('a status of 500 or more is ERROR with error.type; a 4xx is not', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    await traced(houston, () => tracedFetch(houston, upstream({ status: 503 }).fetchImpl)('https://api.example.com/'))
    await traced(houston, () => tracedFetch(houston, upstream({ status: 404 }).fetchImpl)('https://api.example.com/'))
    const [failed, , missing] = rec.spans()
    expect(failed.status).toMatchObject({ code: 2 })
    expect(attrs(failed.attributes)).toMatchObject({ 'http.response.status_code': 503, 'error.type': '503' })
    expect(missing.status?.code ?? 0).not.toBe(2)
    expect(attrs(missing.attributes)['error.type']).toBeUndefined()
  })

  it('a thrown error (an abort) is ERROR with its name as error.type and is rethrown', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const abort = new DOMException('aborted', 'AbortError')
    const f = tracedFetch(houston, upstream({ error: abort }).fetchImpl)
    let thrown: unknown
    await houston.run(() => houston.span('request', () => f('https://api.example.com/').catch((e) => void (thrown = e))))
    expect(thrown).toBe(abort)
    const [client] = rec.spans()
    expect(client.status).toMatchObject({ code: 2 })
    expect(attrs(client.attributes)['error.type']).toBe('AbortError')
  })

  it('makes no span without an active span, and skips ignored hosts', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const up = upstream()
    const f = tracedFetch(houston, up.fetchImpl, { ignore: ['.health.example.com'] })
    await houston.run(() => f('https://api.example.com/'))
    await traced(houston, () => f('https://probe.health.example.com/'))
    expect(up.calls).toHaveLength(2)
    expect(rec.spans().map((s) => s.name)).toEqual(['request'])
  })

  it('sends traceparent only to hosts in propagateTo', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const up = upstream()
    const f = tracedFetch(houston, up.fetchImpl, { propagateTo: ['internal.example.com', /\.svc\.example\.com$/] })
    await traced(houston, async () => {
      await f('https://internal.example.com/x', { headers: { accept: 'application/json' } })
      await f(new Request('https://orders.svc.example.com/x'))
      await f('https://third-party.example.org/x')
    })
    const [internal, svc, third] = up.calls
    const spans = rec.spans()
    expect(internal.headers.get('traceparent')).toBe(`00-${spans[0].traceId}-${spans[0].spanId}-01`)
    expect(internal.headers.get('accept')).toBe('application/json')
    expect(svc.headers.get('traceparent')).toMatch(/^00-/)
    expect(third.headers.get('traceparent')).toBeNull()
  })

  it('feeds http.client.request.duration by method, host, port, status and error.type only', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const f = tracedFetch(houston, upstream({ status: 502 }).fetchImpl)
    await traced(houston, () => f('https://api.example.com:8443/orders/12345?token=x'))
    const metrics = rec.posts.filter((p) => p.url.endsWith('/v1/metrics')).flatMap((p) => (p.body as OtlpMetricsRequest).resourceMetrics[0].scopeMetrics[0].metrics)
    const client = metrics.find((m) => m.name === 'http.client.request.duration')
    expect(client?.unit).toBe('s')
    const points = (client as unknown as { histogram: { dataPoints: { attributes: never }[] } }).histogram.dataPoints
    expect(points.map((p) => attrs(p.attributes))).toEqual([
      { 'http.request.method': 'GET', 'server.address': 'api.example.com', 'server.port': 8443, 'http.response.status_code': 502, 'error.type': '502' },
    ])
  })

  it('the disabled instance gets the fetch back untouched', () => {
    const up = upstream()
    expect(tracedFetch(createHouston(null), up.fetchImpl)).toBe(up.fetchImpl)
  })

  it('never changes the call when describing it fails', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: rec.fetchImpl })
    const up = upstream()
    const f = tracedFetch(houston, up.fetchImpl, { route: () => { throw new Error('bad route') } })
    let status = 0
    await houston.run(() => houston.span('request', async () => void (status = (await f('https://api.example.com/')).status)))
    expect(status).toBe(200)
    expect(up.calls).toHaveLength(1)
  })
})

describe('instrumentFetch', () => {
  it('traces the global fetch but never houston’s own exports through it', async () => {
    const all = recordingFetch()
    const outbound = upstream()
    vi.stubGlobal('fetch', ((input, init) => (String(input).startsWith(OPTIONS.endpoint) ? all.fetchImpl(input, init) : outbound.fetchImpl(input, init))) as typeof fetch)
    const houston = createHouston({ ...OPTIONS, metrics: false }) // exports through the global fetch
    const restore = instrumentFetch(houston)
    try {
      await houston.run(() =>
        houston.span('request', async () => {
          await fetch('https://api.example.com/x')
          await houston.flush() // an export made under an active span
        }),
      )
      await houston.flush()
    } finally {
      restore()
    }
    const names = all.spans().map((s) => s.name)
    expect(outbound.calls).toHaveLength(1)
    expect(names).toEqual(['GET api.example.com', 'request'])
  })

  it('is idempotent, and restore puts the original back', () => {
    const original = upstream().fetchImpl
    vi.stubGlobal('fetch', original)
    const houston = createHouston({ ...OPTIONS, metrics: false, fetch: recordingFetch().fetchImpl })
    const restore = instrumentFetch(houston)
    const patched = globalThis.fetch
    expect(patched).not.toBe(original)
    expect(instrumentFetch(houston)).toBe(restore)
    expect(globalThis.fetch).toBe(patched)
    restore()
    expect(globalThis.fetch).toBe(original)
  })

  it('patches nothing for the disabled instance', () => {
    const original = upstream().fetchImpl
    vi.stubGlobal('fetch', original)
    instrumentFetch(createHouston(null))()
    expect(globalThis.fetch).toBe(original)
  })
})

describe('redactUrlPath', () => {
  it('keeps names and replaces values', () => {
    expect(redactUrlPath('/v1/customers/cus_AbC123dEf456GhI789jKl/charges/42')).toBe('/v1/customers/{id}/charges/{id}')
    expect(redactUrlPath('/api/v2/health')).toBe('/api/v2/health')
  })
})
