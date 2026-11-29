// The invocation helpers: fetch, scheduled and queue handlers and Workflow steps, each one invocation under one
// span, flushed in the call's waitUntil (a step at its end), continuing a parent's traceparent.
import { describe, expect, it } from 'vitest'
import { createHouston, disabledHouston, tracedStep, withQueue, withRequest, withScheduled, withStep } from '../src/index.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

function ctx() {
  const pending: Promise<unknown>[] = []
  return { waitUntil: (p: Promise<unknown>) => void pending.push(p), pending, settle: () => Promise.all(pending) }
}

describe('withRequest', () => {
  it('a SERVER span with method, route and status, continuing traceparent, flushed in waitUntil', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const handler = withRequest(houston, async () => {
      houston.log.info('handling')
      return new Response('ok', { status: 201 })
    }, { route: () => '/items' })
    const c = ctx()
    const res = await handler(new Request('https://api.example.test/items', { method: 'POST', headers: { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` } }), {}, c)
    expect(res.status).toBe(201)
    expect(c.pending).toHaveLength(1)
    await c.settle()
    const [span] = rec.spans()
    expect(span).toMatchObject({ name: 'POST /items', kind: 2, traceId: 'a'.repeat(32), parentSpanId: 'b'.repeat(16) })
    expect(attrs(span.attributes)).toMatchObject({ 'http.request.method': 'POST', 'http.route': '/items', 'http.response.status_code': 201 })
    expect(rec.logs()[0].spanId).toBe(span.spanId)
  })

  it('a throw is an ERROR 500 span and is rethrown; a 5xx response is ERROR', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const c = ctx()
    await expect(withRequest(houston, () => Promise.reject(new Error('down')))(new Request('https://x.test/'), {}, c)).rejects.toThrow('down')
    await withRequest(houston, () => new Response('', { status: 503 }))(new Request('https://x.test/'), {}, c)
    await c.settle()
    const [thrown, returned] = rec.spans()
    expect(thrown.status).toEqual({ code: 2, message: 'down' })
    expect(attrs(thrown.attributes)['http.response.status_code']).toBe(500)
    expect(returned.status.code).toBe(2)
  })

  it('takes a houston per env, and off is a pass-through', async () => {
    const res = await withRequest((env: { off: boolean }) => (env.off ? disabledHouston : disabledHouston), () => new Response('x'))(new Request('https://x.test/'), { off: true }, ctx())
    expect(await res.text()).toBe('x')
  })
})

describe('withScheduled and withQueue', () => {
  it('a cron tick is one `cron <expr>` span and flushes its own records', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const c = ctx()
    await withScheduled(houston, async () => houston.log.info('tick'))({ cron: '*/5 * * * *', scheduledTime: 1_700_000_000_000 }, {}, c)
    await c.settle()
    const [span] = rec.spans()
    expect(span.name).toBe('cron */5 * * * *')
    expect(attrs(span.attributes)).toMatchObject({ 'faas.trigger': 'timer', 'faas.cron': '*/5 * * * *' })
    expect(rec.logs()[0].spanId).toBe(span.spanId)
  })

  it('a queue batch is one CONSUMER span with the batch size; a throw is ERROR and rethrown', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    const c = ctx()
    const batch = { queue: 'emails', messages: [{}, {}, {}] }
    await withQueue(houston, async () => {})(batch, {}, c)
    await expect(withQueue(houston, () => Promise.reject(new Error('poison')))(batch, {}, c)).rejects.toThrow('poison')
    await c.settle()
    const [ok, failed] = rec.spans()
    expect(ok).toMatchObject({ name: 'process emails', kind: 5 })
    expect(attrs(ok.attributes)).toMatchObject({ 'messaging.destination.name': 'emails', 'messaging.batch.message_count': 3 })
    expect(failed.status.code).toBe(2)
  })
})

describe('Workflow steps', () => {
  it('withStep is its own invocation, flushed when the step ends, in the parent’s trace', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    let traceparent: string | undefined
    let requestSpan = { traceId: '', spanId: '' }
    await houston.run(() =>
      houston.span('POST /start', (span) => {
        requestSpan = span
        traceparent = houston.traceparent() // put in the workflow payload
      }),
    )
    const before = rec.posts.length
    const out = await withStep(houston, 'fetch', () => {
      houston.log.info('in the step')
      return 7
    }, { traceparent })
    expect(out).toBe(7)
    expect(rec.posts.length).toBeGreaterThan(before) // sent by the time the step resolved
    const step = rec.spans().find((s) => s.name === 'step fetch')
    expect(step).toMatchObject({ traceId: requestSpan.traceId, parentSpanId: requestSpan.spanId })
    expect(rec.logs().at(-1)?.spanId).toBe(step?.spanId)
  })

  it('tracedStep wraps step.do (with or without config) and leaves the rest of the step alone', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    class Step {
      #calls = 0
      async do(_name: string, ...rest: unknown[]) {
        this.#calls++
        return (rest.at(-1) as () => Promise<unknown>)()
      }
      async sleep() {
        return this.#calls
      }
    }
    const step = tracedStep(houston, new Step(), { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` })
    expect(await step.do('one', async () => 1)).toBe(1)
    expect(await step.do('two', { retries: { limit: 1 } }, async () => 2)).toBe(2)
    expect(await step.sleep()).toBe(2)
    expect(rec.spans().map((s) => [s.name, s.traceId, s.parentSpanId])).toEqual([
      ['step one', 'a'.repeat(32), 'b'.repeat(16)],
      ['step two', 'a'.repeat(32), 'b'.repeat(16)],
    ])
  })

  it('tracedStep works on an RPC-stub step (no .call/.bind on its methods)', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    // like the runtime's WorkflowStep: every property is a callable proxy, and .call/.bind/.apply are remote methods
    const remote = (impl: (...a: unknown[]) => unknown) =>
      new Proxy(impl, {
        get(_t, key) {
          if (key === 'call' || key === 'bind' || key === 'apply') {
            return () => { throw new Error(`The RPC receiver does not implement the method "${String(key)}"`) }
          }
          return undefined
        },
      })
    const stub = new Proxy({} as Record<string, unknown>, {
      get(_t, key) {
        if (key === 'do') return remote((_n, ...rest) => (rest.at(-1) as () => unknown)())
        if (key === 'sleep') return remote(async () => 'slept')
        return undefined
      },
    }) as unknown as { do: (name: string, ...rest: unknown[]) => Promise<unknown>; sleep: () => Promise<string> }
    const step = tracedStep(houston, stub)
    expect(await step.do('one', async () => 1)).toBe(1)
    expect(await step.do('two', { retries: { limit: 1 } }, async () => 2)).toBe(2)
    expect(await step.sleep()).toBe('slept')
    expect(rec.spans().map((s) => s.name)).toEqual(['step one', 'step two'])
  })

  it('a failing step is ERROR and rethrows (so the workflow retries it)', async () => {
    const rec = recordingFetch()
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await expect(withStep(houston, 'charge', () => Promise.reject(new Error('declined')))).rejects.toThrow('declined')
    expect(rec.spans()[0].status).toEqual({ code: 2, message: 'declined' })
  })

  it('off, steps run untouched', async () => {
    const step = { do: async (_n: string, fn: () => Promise<number>) => fn() }
    expect(tracedStep(disabledHouston, step)).toBe(step)
    expect(await withStep(disabledHouston, 's', () => 3)).toBe(3)
  })
})
