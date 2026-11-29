import { describe, expect, it } from 'vitest'
import { handleAgentChat, type AgentSSEEvent } from 'drizzle-cube/server'
import { ModelError, type ModelRequest, type ModelResult } from '../model'
import { WorkersAiProvider } from './workers-ai-provider'
import { semanticLayerFor } from './app'
import type { CubeContext } from './scope'

/** A runner that answers from a script, one answer per call, and keeps every request. */
function scripted(answers: Partial<ModelResult>[]) {
  const reqs: ModelRequest[] = []
  const run = async (req: ModelRequest): Promise<ModelResult> => {
    reqs.push(structuredClone(req))
    const a = answers[reqs.length - 1]
    if (!a) throw new ModelError('unavailable', 'out of answers', 3)
    return { model: req.model, text: '', toolCalls: [], ms: 5, ...a }
  }
  return { reqs, run }
}

async function events(p: WorkersAiProvider, answer: Partial<ModelResult>) {
  const out = []
  const stream = (async function* () {
    yield { model: 'm', text: '', toolCalls: [], ms: 1, ...answer }
  })()
  for await (const e of p.parseStreamEvents(stream)) out.push(e)
  return out
}

describe('WorkersAiProvider events', () => {
  it('emits text, each call with its id and parsed input, then tool_calls', async () => {
    const p = new WorkersAiProvider(scripted([]).run)
    expect(await events(p, { text: 'Looking.', toolCalls: [{ id: 'c1', name: 'discover_cubes', arguments: { topic: 'spans' } }], usage: { inputTokens: 9, outputTokens: 2 } })).toEqual([
      { type: 'text_delta', text: 'Looking.' },
      { type: 'tool_use_start', id: 'c1', name: 'discover_cubes' },
      { type: 'tool_use_end', id: 'c1', input: { topic: 'spans' } },
      { type: 'message_meta', stopReason: 'tool_calls', inputTokens: 9, outputTokens: 2 },
    ])
  })

  it('flags arguments that never parsed', async () => {
    const p = new WorkersAiProvider(scripted([]).run)
    const e = await events(p, { toolCalls: [{ id: 'c1', name: 'execute_query', arguments: '{"measures": [' }] })
    expect(e[1]).toEqual({ type: 'tool_use_end', id: 'c1', input: {}, parseError: true })
  })

  it('stops, or says the answer was cut off', async () => {
    const p = new WorkersAiProvider(scripted([]).run)
    expect((await events(p, { text: 'Done.', finish: 'stop' })).at(-1)).toMatchObject({ stopReason: 'stop' })
    expect((await events(p, { text: 'Half', finish: 'length' })).at(-1)).toMatchObject({ stopReason: 'length' })
    expect(p.isTruncated('length')).toBe(true)
    expect(p.shouldContinue('tool_calls')).toBe(true)
    expect(p.shouldContinue('stop')).toBe(false)
  })

  it('renames an id the conversation already used', async () => {
    const p = new WorkersAiProvider(scripted([]).run)
    await events(p, { toolCalls: [{ id: 'call_0', name: 'a', arguments: {} }] })
    const e = await events(p, { toolCalls: [{ id: 'call_0', name: 'b', arguments: {} }] })
    expect(e[0]).toMatchObject({ type: 'tool_use_start', name: 'b' })
    expect((e[0] as { id: string }).id).not.toBe('call_0')
  })
})

describe('WorkersAiProvider messages', () => {
  it('turns the loop’s history into chat messages, tool results as tool messages', () => {
    const p = new WorkersAiProvider(scripted([]).run)
    const results = p.formatToolResults([{ toolUseId: 'c1', toolName: 'discover_cubes', content: '{"cubes":[]}' }])
    const { messages } = p.formatMessages(
      [
        { role: 'user', content: 'errors?' },
        { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'c1', name: 'discover_cubes', input: { topic: 'errors' } }] },
        ...(results as never[]),
      ],
      'SYSTEM',
    )
    expect(messages).toEqual([
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'errors?' },
      { role: 'assistant', content: 'Looking.', toolCalls: [{ id: 'c1', name: 'discover_cubes', arguments: { topic: 'errors' } }] },
      { role: 'tool', toolCallId: 'c1', content: '{"cubes":[]}' },
    ])
  })

  it('adds noteFor’s words to a successful tool result', async () => {
    const p = new WorkersAiProvider(scripted([]).run, { noteFor: (name, input) => (name === 'execute_query' && input.limit === 5 ? 'clipped' : null) })
    await events(p, { toolCalls: [{ id: 'q1', name: 'execute_query', arguments: { limit: 5 } }, { id: 'q2', name: 'execute_query', arguments: {} }] })
    const [a, b] = p.formatToolResults([
      { toolUseId: 'q1', content: 'rows' },
      { toolUseId: 'q2', content: 'rows' },
    ])
    expect(a.content).toContain('rows')
    expect(a.content).toContain('clipped')
    expect(b.content).toBe('rows')
  })

  it('reports each call’s time, and turns model errors into words', async () => {
    const calls: { ms: number; ok: boolean }[] = []
    const s = scripted([{ text: 'hi' }])
    const p = new WorkersAiProvider(s.run, { onCall: (r) => calls.push(r) })
    const params = { model: '@cf/x', maxTokens: 100, system: 'S', tools: [{ name: 't', description: 'd', parameters: { type: 'object' as const, properties: {} } }], messages: [{ role: 'user' as const, content: 'q' }] }
    await p.createStream(params)
    await expect(p.createStream(params)).rejects.toBeInstanceOf(ModelError)
    expect(calls).toEqual([
      { ms: 5, ok: true },
      { ms: 3, ok: false },
    ])
    expect(s.reqs[0]).toMatchObject({ model: '@cf/x', maxTokens: 100, tools: [{ name: 't' }], messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'q' }] })
    expect(p.formatError(new ModelError('not_configured', 'x'))).toMatch(/AI/)
  })
})

describe('a full tool-call turn through drizzle-cube’s agent loop', () => {
  const ctx: CubeContext = { projects: [{ id: 'p1', slug: 'one', name: 'One' }], projectIds: ['p1'], scope: 'project', window: { from: 0, to: 3600_000 }, now: 3600_000, userId: 'u1' }

  it('runs the query the model asks for, hands back the rows, and ends on the answer', async () => {
    const sql: string[] = []
    const layer = semanticLayerFor('houston', async (q) => (sql.push(q), { rows: [{ 'Spans.count': 3 }], columns: ['Spans.count'] }))
    const s = scripted([
      { text: 'Counting spans.', toolCalls: [{ id: 'c1', name: 'execute_query', arguments: { measures: ['Spans.count'] } }] },
      { text: 'There were 3 spans.', finish: 'stop' },
    ])
    const out: AgentSSEEvent[] = []
    for await (const e of handleAgentChat({ message: 'how many spans?', semanticLayer: layer, securityContext: ctx as never, agentConfig: { llmProvider: new WorkersAiProvider(s.run), model: '@cf/x', maxTurns: 4 }, apiKey: '' })) out.push(e)
    expect(out.map((e) => e.type)).toEqual(['text_delta', 'tool_use_start', 'tool_use_result', 'turn_complete', 'text_delta', 'done'])
    expect(out[2]).toMatchObject({ data: { id: 'c1', name: 'execute_query' } })
    expect(sql).toHaveLength(1)
    expect(sql[0]).toContain(`IN ('p1')`)
    // the second call carries the assistant's call and the tool's answer
    const second = s.reqs[1].messages
    expect(second.at(-2)).toMatchObject({ role: 'assistant', toolCalls: [{ id: 'c1', name: 'execute_query' }] })
    expect(second.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'c1' })
    expect((second.at(-1) as { content: string }).content).toContain('"Spans.count":3')
  })
})
