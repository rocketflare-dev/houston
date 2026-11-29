// `./genai`: model calls as CLIENT children of the active span with the gen_ai.* attributes, errors, a finished
// call, and the sink for another tracer's spans: reparented under the request, never carrying content.
import { describe, expect, it } from 'vitest'
import { genAiSpanSink, isContentAttribute, recordGenAi, reparent, toHoustonSpan, traceGenAi, type ForeignSpan } from '../src/genai.ts'
import { createHouston, disabledHouston } from '../src/index.ts'
import { attrs, OPTIONS, recordingFetch } from './helpers.ts'

const PROMPT = 'tell me the launch codes 8812'
const COMPLETION = 'the codes are 0000 0000'

function setup() {
  const rec = recordingFetch()
  const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
  const underRequest = async (fn: () => Promise<unknown>) => {
    let request = { traceId: '', spanId: '' }
    await houston.run(() =>
      houston.span('POST /chat', async (span) => {
        request = { traceId: span.traceId, spanId: span.spanId }
        await fn().catch(() => {})
      }),
    )
    return { request, spans: rec.spans() }
  }
  return { rec, houston, underRequest }
}

describe('traceGenAi', () => {
  it('a call is a CLIENT `<operation> <model>` child of the active span with the gen_ai attributes', async () => {
    const { houston, underRequest } = setup()
    const { request, spans } = await underRequest(() =>
      traceGenAi(
        houston,
        { provider: 'anthropic', model: 'model-a', maxTokens: 512, attributes: { 'gen_ai.input.messages': PROMPT, 'app.feature': 'chat' } },
        async () => ({ text: COMPLETION, model: 'model-a-2026', usage: { in: 12, out: 34 }, stop: 'end_turn' }),
        (r) => ({ responseModel: r.model, inputTokens: r.usage.in, outputTokens: r.usage.out, finishReasons: [r.stop], attributes: { 'gen_ai.output.messages': r.text } }),
      ),
    )
    const span = spans.find((s) => s.name === 'chat model-a')
    expect(span).toMatchObject({ kind: 3, traceId: request.traceId, parentSpanId: request.spanId })
    expect(attrs(span?.attributes)).toEqual({
      'app.feature': 'chat',
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'model-a',
      'gen_ai.request.max_tokens': 512,
      'gen_ai.response.model': 'model-a-2026',
      'gen_ai.usage.input_tokens': 12,
      'gen_ai.usage.output_tokens': 34,
      'gen_ai.response.finish_reasons': ['end_turn'],
    })
  })

  it('setResponse inside the run records usage (a stream), and logs inside it are correlated', async () => {
    const { houston, rec, underRequest } = setup()
    const { spans } = await underRequest(() =>
      traceGenAi(houston, { operation: 'embeddings', provider: 'openai', model: 'embed-1' }, (call) => {
        houston.log.info('embedding')
        call.setResponse({ inputTokens: 7 })
        return [0.1, 0.2]
      }),
    )
    const span = spans.find((s) => s.name === 'embeddings embed-1')
    expect(attrs(span?.attributes)['gen_ai.usage.input_tokens']).toBe(7)
    expect(rec.logs()[0].spanId).toBe(span?.spanId)
  })

  it('a failed call is ERROR with error.type and an exception event, and rethrows', async () => {
    const { houston, underRequest } = setup()
    const error = Object.assign(new Error('rate limited'), { code: 'rate_limit_error' })
    let caught: unknown
    const { spans } = await underRequest(async () => {
      caught = await traceGenAi(houston, { provider: 'openai', model: 'm' }, () => Promise.reject(error)).catch((e) => e)
    })
    expect(caught).toBe(error)
    const span = spans.find((s) => s.name === 'chat m')
    expect(span?.status).toEqual({ code: 2, message: 'rate limited' })
    expect(attrs(span?.attributes)['error.type']).toBe('rate_limit_error')
    expect(span?.events.map((e) => e.name)).toEqual(['exception'])
  })

  it('off, it just runs', async () => {
    expect(await traceGenAi(disabledHouston, { provider: 'p', model: 'm' }, () => 5)).toBe(5)
  })
})

describe('recordGenAi', () => {
  it('records a finished call with its own times under the active span', async () => {
    const { houston, underRequest } = setup()
    const { request, spans } = await underRequest(async () =>
      recordGenAi(houston, { provider: 'gcp.gemini', model: 'g', startTime: new Date(1_700_000_000_000), endTime: 1_700_000_000_250, outputTokens: 3 }),
    )
    const span = spans.find((s) => s.name === 'chat g')
    expect(span?.parentSpanId).toBe(request.spanId)
    expect(span?.startTimeUnixNano).toBe('1700000000000000000')
    expect(span?.endTimeUnixNano).toBe('1700000000250000000')
  })
})

describe('content', () => {
  it.each([
    'gen_ai.input.messages',
    'gen_ai.output.messages',
    'gen_ai.system_instructions',
    'gen_ai.tool.call.arguments',
    'gen_ai.tool.call.result',
    'gen_ai.prompt.0.content',
    'input.value',
    'output.value',
    'llm.input_messages.0.message.content',
    'tracer.observation.input',
  ])('%s is content', (key) => expect(isContentAttribute(key)).toBe(true))

  it.each(['gen_ai.usage.input_tokens', 'gen_ai.request.model', 'gen_ai.tool.name', 'llm.token_count.prompt', 'gen_ai.response.finish_reasons'])(
    '%s is not',
    (key) => expect(isContentAttribute(key)).toBe(false),
  )
})

const TRACE = 'a'.repeat(32)
const foreign = (over: Partial<ForeignSpan> = {}): ForeignSpan => ({
  traceId: TRACE,
  spanId: 'b'.repeat(16),
  name: 'invoke_agent chat',
  kind: 'agent',
  startTime: new Date(1_700_000_000_000),
  endTime: new Date(1_700_000_001_000),
  status: 'ok',
  attributes: { 'gen_ai.operation.name': 'invoke_agent', 'input.value': PROMPT, 'output.value': COMPLETION },
  ...over,
})

describe('genAiSpanSink', () => {
  it('forwards another tracer’s spans as children of the request, with no content', async () => {
    const { houston, rec, underRequest } = setup()
    const { request, spans } = await underRequest(async () => {
      const sink = genAiSpanSink(houston)
      await sink([
        foreign(),
        foreign({
          spanId: 'c'.repeat(16),
          parentSpanId: 'b'.repeat(16),
          name: 'chat model-a',
          kind: 'llm',
          status: 'error',
          statusMessage: 'overloaded',
          attributes: { 'gen_ai.request.model': 'model-a', 'gen_ai.input.messages': PROMPT, 'gen_ai.output.messages': COMPLETION, 'gen_ai.usage.input_tokens': 9 },
          ...({ content: { input: PROMPT, output: COMPLETION } } as object),
        }),
      ])
    })
    const root = spans.find((s) => s.name === 'invoke_agent chat')
    const llm = spans.find((s) => s.name === 'chat model-a')
    expect(root).toMatchObject({ traceId: request.traceId, parentSpanId: request.spanId, kind: 1 })
    expect(llm).toMatchObject({ traceId: request.traceId, parentSpanId: root?.spanId, kind: 3, status: { code: 2, message: 'overloaded' } })
    expect(attrs(llm?.attributes)).toEqual({ 'gen_ai.request.model': 'model-a', 'gen_ai.usage.input_tokens': 9 })
    const payload = JSON.stringify(rec.posts)
    expect(payload).not.toContain(PROMPT)
    expect(payload).not.toContain(COMPLETION)
  })

  it('parent: null keeps the foreign trace; a traceparent parent is used as given', async () => {
    const { houston, rec } = setup()
    await genAiSpanSink(houston, { parent: null })([foreign()])
    expect(rec.spans()[0]).toMatchObject({ traceId: TRACE })
    expect(rec.spans()[0].parentSpanId).toBeUndefined()
    await genAiSpanSink(houston, { parent: `00-${'d'.repeat(32)}-${'e'.repeat(16)}-01` })([foreign()])
    expect(rec.spans()[1]).toMatchObject({ traceId: 'd'.repeat(32), parentSpanId: 'e'.repeat(16) })
  })

  it('a span with bad ids is dropped, and a sink never rejects', async () => {
    expect(toHoustonSpan(foreign({ traceId: 'nope' }))).toBeNull()
    const rec = recordingFetch({ fail: true })
    const houston = createHouston({ ...OPTIONS, fetch: rec.fetchImpl })
    await expect(genAiSpanSink(houston)([foreign()])).resolves.toBeUndefined()
    await expect(genAiSpanSink(disabledHouston)([foreign()])).resolves.toBeUndefined()
  })

  it('reparent leaves spans of other traces alone', () => {
    const data = [toHoustonSpan(foreign()), toHoustonSpan(foreign({ traceId: 'f'.repeat(32), spanId: '1'.repeat(16), parentSpanId: '2'.repeat(16) }))]
    const out = reparent(data.filter((s) => s !== null), { traceId: 'd'.repeat(32), spanId: 'e'.repeat(16) })
    expect(out.map((s) => s.traceId)).toEqual(['d'.repeat(32), 'f'.repeat(32)])
  })
})
