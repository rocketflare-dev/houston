/**
 * The core: payload shape for logs and spans (resource, ids, severity, attributes), correlation
 * with the active span, batching per invocation, the backlog, failures that never reject, and the
 * disabled instance with no config.
 */
import { describe, expect, it } from 'vitest'
import {
  createHouston,
  disabledHouston,
  houstonOptionsFromEnv,
  isSpanId,
  isTraceId,
  SDK_VERSION,
} from '../src/index.ts'
import type { OtlpLogsRequest } from '../src/otlp.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

describe('payload shape', () => {
  it('posts logs as OTLP JSON with the resource, severity, attributes and the active span ids', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    let traceId = ''
    let spanId = ''
    await houston.run(async () => {
      await houston.span('work', span => {
        traceId = span.traceId
        spanId = span.spanId
        houston.log.warn('slow answer', { 'http.route': '/x', took: 1.5, retried: true })
      })
      houston.log.info('outside the span')
    })

    const logPost = rec.posts.find(p => p.url === 'https://houston.example.test/v1/logs')
    expect(logPost?.headers.get('authorization')).toBe('Bearer hs_test_key')
    expect(logPost?.headers.get('content-type')).toBe('application/json')
    const body = logPost?.body as OtlpLogsRequest
    const resource = attrs(body.resourceLogs[0].resource.attributes)
    expect(resource).toMatchObject({
      'service.name': 'checkout',
      'service.version': 'abc123',
      'deployment.environment.name': 'test',
    })

    const [warn, info] = rec.logs()
    expect(warn).toMatchObject({
      severityNumber: 13,
      severityText: 'WARN',
      body: { stringValue: 'slow answer' },
      traceId,
      spanId,
    })
    expect(attrs(warn.attributes)).toEqual({
      'http.route': '/x',
      took: 1.5,
      retried: true,
    })
    expect(warn.timeUnixNano).toMatch(/^\d{19}$/)
    // Outside the span: no ids.
    expect(info.traceId).toBeUndefined()
    expect(info.severityNumber).toBe(9)
  })

  it('sends an event by name, without a body, in the active span and whatever minSeverity says', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl, minSeverity: 'error' })
    let ids = {}
    await houston.run(() =>
      houston.span('checkout', span => {
        ids = { traceId: span.traceId, spanId: span.spanId }
        houston.log.info('dropped')
        houston.event('order.placed', { 'order.total': 42.5 })
        houston.event('payment.declined', {}, { severity: 'warn', message: 'Card declined', error: new TypeError('expired') })
      }),
    )
    const [placed, declined, ...rest] = rec.logs()
    expect(rest).toEqual([])
    expect(placed).toMatchObject({ ...ids, eventName: 'order.placed', severityNumber: 9 })
    expect(placed).not.toHaveProperty('body')
    expect(attrs(placed.attributes)).toEqual({ 'order.total': 42.5 })
    expect(declined).toMatchObject({ eventName: 'payment.declined', severityNumber: 13, body: { stringValue: 'Card declined' } })
    expect(attrs(declined.attributes)).toMatchObject({ 'exception.type': 'TypeError' })
  })

  it('posts spans with hex ids, parentage, kind, status, events and nanosecond times', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await houston.run(async () => {
      await houston
        .span(
          'parent',
          async () => {
            const child = houston.startSpan('child', { kind: 'client', attributes: { n: 2 } })
            child.end()
            throw new TypeError('boom')
          },
          { kind: 'server', startTime: 1_700_000_000_000 }
        )
        .catch(() => {})
    })
    const spans = rec.spans()
    const parent = spans.find(s => s.name === 'parent')
    const child = spans.find(s => s.name === 'child')
    expect(parent && child).toBeTruthy()
    if (!parent || !child) return
    expect(isTraceId(parent.traceId) && isSpanId(parent.spanId)).toBe(true)
    expect(parent.parentSpanId).toBeUndefined()
    expect(child.traceId).toBe(parent.traceId)
    expect(child.parentSpanId).toBe(parent.spanId)
    expect(parent.kind).toBe(2)
    expect(child.kind).toBe(3)
    expect(parent.startTimeUnixNano).toBe('1700000000000000000')
    expect(BigInt(parent.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(parent.startTimeUnixNano))
    expect(parent.status).toEqual({ code: 2, message: 'boom' })
    expect(child.status).toEqual({ code: 0 })
    expect(attrs(child.attributes)).toEqual({ n: 2 })
    const exception = parent.events.find(e => e.name === 'exception')
    expect(attrs((exception?.attributes ?? []))).toMatchObject({
      'exception.type': 'TypeError',
      'exception.message': 'boom',
    })
  })

  it('continues a trace from a traceparent', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const traceId = '0af7651916cd43dd8448eb211c80319c'
    await houston.run(() => {
      houston.startSpan('joined', { parent: `00-${traceId}-b7ad6b7169203331-01` }).end()
      houston.startSpan('bad header', { parent: '00-zz-yy-01' }).end()
    })
    const [joined, fresh] = rec.spans()
    expect(joined.traceId).toBe(traceId)
    expect(joined.parentSpanId).toBe('b7ad6b7169203331')
    expect(fresh.traceId).not.toBe(traceId)
    expect(fresh.parentSpanId).toBeUndefined()
  })

  it('logs an error with exception attributes', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await houston.run(() => houston.log.error('failed', { job: 'x' }, new RangeError('too far')))
    const [log] = rec.logs()
    expect(log.severityNumber).toBe(17)
    expect(attrs(log.attributes)).toMatchObject({
      job: 'x',
      'exception.type': 'RangeError',
      'exception.message': 'too far',
    })
  })
})

describe('batching', () => {
  it('sends nothing until the invocation ends, then one POST per signal per chunk', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, maxBatchSize: 2, fetch: rec.fetchImpl })
    await houston.run(() => {
      for (let i = 0; i < 5; i++) houston.log.info(`line ${i}`)
      houston.startSpan('one').end()
      expect(rec.posts).toHaveLength(0)
    })
    expect(rec.posts.filter(p => p.url.endsWith('/v1/logs'))).toHaveLength(3)
    expect(rec.posts.filter(p => p.url.endsWith('/v1/traces'))).toHaveLength(1)
    expect(rec.logs().map(l => l.body?.stringValue)).toEqual([
      'line 0',
      'line 1',
      'line 2',
      'line 3',
      'line 4',
    ])
  })

  it('hands the flush to waitUntil instead of awaiting it', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const pending: Promise<unknown>[] = []
    const result = await houston.run(
      () => {
        houston.log.info('hi')
        return 42
      },
      { waitUntil: p => void pending.push(p) }
    )
    expect(result).toBe(42)
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
    expect(rec.logs()).toHaveLength(1)
  })

  it('keeps concurrent invocations apart', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    let release = () => {}
    const gate = new Promise<void>(r => {
      release = r
    })
    const a = houston.run(async () => {
      houston.log.info('from a')
      await gate
    })
    await houston.run(() => houston.log.info('from b'))
    expect(rec.logs().map(l => l.body?.stringValue)).toEqual(['from b'])
    release()
    await a
    expect(rec.logs().map(l => l.body?.stringValue)).toEqual(['from b', 'from a'])
  })

  it('carries records made outside any invocation with the next flush', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    houston.log.info('at module scope')
    expect(rec.posts).toHaveLength(0)
    await houston.run(() => houston.log.info('in a request'))
    expect(rec.logs().map(l => l.body?.stringValue)).toEqual(['in a request', 'at module scope'])
  })

  it('drops records past maxQueueSize instead of growing', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, maxQueueSize: 3, fetch: rec.fetchImpl })
    await houston.run(() => {
      for (let i = 0; i < 10; i++) houston.log.info(`line ${i}`)
    })
    expect(rec.logs()).toHaveLength(3)
  })

  it('exportSpans posts foreign spans at once', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await houston.exportSpans([
      {
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        name: 'chat claude',
        kind: 'client',
        startTime: 1,
        endTime: 2,
        status: 'ok',
        attributes: { 'gen_ai.request.model': 'm' },
        events: [],
      },
    ])
    expect(rec.spans()).toEqual([expect.objectContaining({ name: 'chat claude', kind: 3 })])
  })
})

describe('failures never reach the caller', () => {
  it('a network error or a non-2xx is reported, and run still resolves with the result', async () => {
    for (const mode of [{ fail: true }, { status: 503 }]) {
      const rec = recordingFetch(mode)
      const errors: string[] = []
      const houston = createHouston({
        ...OPTIONS,
        fetch: rec.fetchImpl,
        onExportError: (_err, signal) => {
          errors.push(signal)
          throw new Error('a reporter that throws is ignored')
        },
      })
      const out = await houston.run(() => {
        houston.log.info('x')
        houston.startSpan('y').end()
        return 'ok'
      })
      expect(out).toBe('ok')
      expect(errors.sort()).toEqual(['logs', 'traces'])
      await expect(houston.flush()).resolves.toBeUndefined()
    }
  })

  it('a waitUntil that throws falls back to awaiting the flush', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await houston.run(() => houston.log.info('x'), {
      waitUntil: () => {
        throw new Error('no context')
      },
    })
    expect(rec.logs()).toHaveLength(1)
  })

  it('an error inside run is rethrown after the flush', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await expect(
      houston.run(() => {
        houston.log.error('about to fail')
        throw new Error('handler failed')
      })
    ).rejects.toThrow('handler failed')
    expect(rec.logs()).toHaveLength(1)
  })
})

describe('off without config', () => {
  it('no endpoint or key → the disabled instance, which sends nothing', async () => {
    expect(houstonOptionsFromEnv({}, { serviceName: 's' })).toBeNull()
    expect(
      houstonOptionsFromEnv({ HOUSTON_OTLP_ENDPOINT: 'https://h' }, { serviceName: 's' })
    ).toBeNull()
    expect(
      houstonOptionsFromEnv(
        { HOUSTON_OTLP_ENDPOINT: 'https://h', HOUSTON_API_KEY: ' ' },
        { serviceName: 's' }
      )
    ).toBeNull()
    expect(createHouston(null)).toBe(disabledHouston)
    expect(createHouston({ ...OPTIONS, apiKey: '' })).toBe(disabledHouston)

    const houston = createHouston(null)
    expect(houston.enabled).toBe(false)
    const out = await houston.run(async () => {
      houston.log.error('nothing')
      return houston.span('s', span => span.isRecording)
    })
    expect(out).toBe(false)
  })

  it('both values set → options with the env overrides', () => {
    const options = houstonOptionsFromEnv(
      {
        HOUSTON_OTLP_ENDPOINT: 'https://h.example',
        HOUSTON_API_KEY: 'k',
        HOUSTON_ENVIRONMENT: 'staging',
      },
      { serviceName: 'svc', environment: 'production', serviceVersion: 'v1' }
    )
    expect(options).toEqual({
      endpoint: 'https://h.example',
      apiKey: 'k',
      serviceName: 'svc',
      environment: 'staging',
      serviceVersion: 'v1',
    })
  })
})

describe('switches and metadata', () => {
  const ENV = { HOUSTON_OTLP_ENDPOINT: 'https://h.example', HOUSTON_API_KEY: 'k' }

  it('HOUSTON_ENABLED=false turns it off even with an endpoint and key', () => {
    for (const off of ['false', '0', 'off', 'OFF', 'no', 'disabled']) {
      expect(houstonOptionsFromEnv({ ...ENV, HOUSTON_ENABLED: off })).toBeNull()
    }
    expect(houstonOptionsFromEnv({ ...ENV, HOUSTON_ENABLED: 'true' })).not.toBeNull()
    expect(createHouston({ ...OPTIONS, enabled: false })).toBe(disabledHouston)
  })

  it('reads the service name and version from the env, the version falling back to version metadata', () => {
    expect(houstonOptionsFromEnv({ ...ENV, CF_VERSION_METADATA: { id: 'v-1' } })).toMatchObject({
      serviceName: 'unknown_service',
      serviceVersion: 'v-1',
    })
    expect(
      houstonOptionsFromEnv({ ...ENV, HOUSTON_SERVICE_NAME: 'api', HOUSTON_SERVICE_VERSION: 'abc', CF_VERSION_METADATA: { id: 'v-1' } }),
    ).toMatchObject({ serviceName: 'api', serviceVersion: 'abc' })
  })

  it('traceparent() is the active span as a header value, undefined outside one', async () => {
    const houston = createHouston({ ...OPTIONS, fetch: recordingFetch().fetchImpl })
    expect(houston.traceparent()).toBeUndefined()
    await houston.run(() =>
      houston.span('x', (span) => {
        expect(houston.traceparent()).toBe(`00-${span.traceId}-${span.spanId}-01`)
      }),
    )
    expect(disabledHouston.traceparent()).toBeUndefined()
  })

  it('HOUSTON_DB_QUERY_TEXT=false sets dbQueryText false; unset leaves it on', () => {
    expect(houstonOptionsFromEnv({ ...ENV, HOUSTON_DB_QUERY_TEXT: 'false' })?.dbQueryText).toBe(false)
    expect(createHouston(houstonOptionsFromEnv({ ...ENV, HOUSTON_DB_QUERY_TEXT: 'false' })).dbQueryText).toBe(false)
    expect(createHouston(houstonOptionsFromEnv(ENV)).dbQueryText).toBe(true)
  })

  it('SDK_VERSION matches the package version', async () => {
    const { readFile } = await import('node:fs/promises')
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(SDK_VERSION).toBe(pkg.version)
  })
})

describe('bound values never leave through an error', () => {
  const SECRET = 'sk_live_core_probe_9917'
  const ormError = () => new Error(`Failed query: select $1::uuid\nparams: ${SECRET},other`)

  it('cut from span status, exception events and logged errors', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await houston.run(async () => {
      houston.log.error('failed', {}, ormError())
      // an untyped caller passing a serialised error as an attribute
      houston.log.warn('as a plain object', { err: { type: 'Error', message: ormError().message, stack: ormError().stack } } as never)
      await houston.span('work', () => Promise.reject(ormError())).catch(() => {})
    })
    const [span] = rec.spans()
    expect(span.status).toEqual({ code: 2, message: 'Failed query: select $1::uuid' })
    expect(rec.logs()).toHaveLength(2)
    expect(JSON.stringify(rec.posts)).not.toContain(SECRET)
  })
})
