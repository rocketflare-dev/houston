import { describe, expect, it } from 'vitest'
import { keyValueArgs, ModelError, normaliseWorkersAi, runModel } from './model'

const req = { model: '@cf/acme/tiny', messages: [{ role: 'user' as const, content: 'hi' }], tools: [{ name: 'build_query', description: 'd', parameters: { type: 'object' } }], toolChoice: { name: 'build_query' } }

const fakeAi = (answer: unknown) => {
  const calls: { model: string; input: Record<string, unknown> }[] = []
  return { calls, AI: { run: async (model: string, input: Record<string, unknown>) => (calls.push({ model, input }), answer) } as unknown as Ai }
}

describe('runModel dispatch', () => {
  it('runs @cf/ ids on the AI binding, tools in the function shape', async () => {
    const f = fakeAi({ response: 'ok', tool_calls: [] })
    const r = await runModel({ AI: f.AI }, req)
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0].model).toBe('@cf/acme/tiny')
    expect(f.calls[0].input.tools).toEqual([{ type: 'function', function: req.tools[0] }])
    expect(f.calls[0].input.tool_choice).toEqual({ type: 'function', function: { name: 'build_query' } })
    expect(r).toMatchObject({ model: '@cf/acme/tiny', text: 'ok', toolCalls: [] })
    expect(r.ms).toBeGreaterThanOrEqual(0)
  })

  it('refuses other prefixes without calling anything', async () => {
    const f = fakeAi({})
    for (const model of ['openai/gpt-x', '@hf/some/model', 'claude', ''])
      await expect(runModel({ AI: f.AI }, { ...req, model })).rejects.toMatchObject({ kind: 'unsupported_model' })
    expect(f.calls).toHaveLength(0)
  })

  it('says when the binding is missing', async () => {
    await expect(runModel({}, req)).rejects.toMatchObject({ kind: 'not_configured' })
  })

  it('turns a binding failure into unavailable', async () => {
    const AI = { run: async () => Promise.reject(new Error('3040: capacity')) } as unknown as Ai
    const e = await runModel({ AI }, req).catch((x) => x)
    expect(e).toBeInstanceOf(ModelError)
    expect(e.kind).toBe('unavailable')
  })
})

describe('normaliseWorkersAi', () => {
  it('reads the OpenAI-style shape (arguments as a JSON string)', () => {
    const r = normaliseWorkersAi({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'build_query', arguments: '{"signal":"logs"}' } }] } }] })
    expect(r).toMatchObject({ text: '', toolCalls: [{ id: 'c1', name: 'build_query', arguments: { signal: 'logs' } }], finish: 'tool_calls' })
  })

  it('reads the legacy shape (arguments as an object, flat or nested)', () => {
    expect(normaliseWorkersAi({ response: '', tool_calls: [{ name: 'build_query', arguments: { signal: 'spans' } }] }).toolCalls).toEqual([{ id: 'call_0', name: 'build_query', arguments: { signal: 'spans' } }])
    expect(normaliseWorkersAi({ response: '', tool_calls: [{ type: 'function', function: { name: 'x', arguments: { a: 1 } } }] }).toolCalls).toEqual([{ id: 'call_0', name: 'x', arguments: { a: 1 } }])
  })

  it('keeps text answers and skips nameless calls', () => {
    expect(normaliseWorkersAi({ response: 'hello', tool_calls: [{ arguments: {} }] })).toMatchObject({ text: 'hello', toolCalls: [], finish: 'stop' })
  })

  it('parses arguments that arrive in the key/value call format', () => {
    const raw = '<tool_call>build_query<arg_key>signal</arg_key><arg_value>logs</arg_value><arg_key>filters</arg_key><arg_value>[{"field":"service","op":"eq","value":"api"}]</arg_value><arg_key>search</arg_key><arg_value></arg_value></tool_call>'
    expect(keyValueArgs(raw)).toEqual({ signal: 'logs', filters: [{ field: 'service', op: 'eq', value: 'api' }], search: '' })
    expect(normaliseWorkersAi({ choices: [{ message: { tool_calls: [{ function: { name: 'build_query', arguments: raw } }] } }] }).toolCalls[0].arguments).toMatchObject({ signal: 'logs' })
  })

  it('leaves unparseable arguments as text and rejects empty answers', () => {
    expect(normaliseWorkersAi({ tool_calls: [{ name: 'x', arguments: 'not json' }] }).toolCalls[0].arguments).toBe('not json')
    expect(() => normaliseWorkersAi(null)).toThrow(ModelError)
  })
})

describe('multi-turn tool use', () => {
  const turn = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: 'how many?' },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 'count', arguments: { table: 'logs' } }] },
    { role: 'tool' as const, toolCallId: 'c1', content: '{"rows":42}' },
  ]

  it('sends assistant calls and tool answers in the OpenAI-style shape', async () => {
    const f = fakeAi({ choices: [{ message: { content: '42 rows' }, finish_reason: 'stop' }] })
    await runModel({ AI: f.AI }, { model: '@cf/acme/tiny', messages: turn })
    const sent = f.calls[0].input.messages as Record<string, unknown>[]
    expect(sent[2]).toEqual({ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'count', arguments: '{"table":"logs"}' } }] })
    expect(sent[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"rows":42}' })
    expect(sent[1]).toEqual({ role: 'user', content: 'how many?' })
  })

  it('reads the finish reason and token usage', () => {
    const r = normaliseWorkersAi({ choices: [{ message: { content: 'cut' }, finish_reason: 'length' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
    expect(r).toMatchObject({ finish: 'length', usage: { inputTokens: 10, outputTokens: 5 } })
  })

  it('prefers the choices’ calls (with ids) over the top-level copy without', () => {
    const r = normaliseWorkersAi({
      choices: [{ message: { content: null, tool_calls: [{ id: 'chatcmpl-tool-1', type: 'function', function: { name: 'count', arguments: '{"table":"logs"}' } }] }, finish_reason: 'tool_calls' }],
      tool_calls: [{ name: 'count', arguments: { table: 'logs' } }],
    })
    expect(r.toolCalls).toEqual([{ id: 'chatcmpl-tool-1', name: 'count', arguments: { table: 'logs' } }])
  })

  it('gives calls without an id unique ones', () => {
    const r = normaliseWorkersAi({ tool_calls: [{ name: 'a', arguments: {} }, { id: 'call_0', name: 'b', arguments: {} }, { name: 'c', arguments: {} }] })
    expect(r.toolCalls.map((c) => c.id)).toEqual(['call_1', 'call_0', 'call_2'])
  })

  it('reads the Responses shape (function calls and output text)', () => {
    const r = normaliseWorkersAi({
      output: [
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'think' }] },
        { type: 'function_call', call_id: 'fc1', name: 'count', arguments: '{"table":"spans"}' },
        { type: 'message', content: [{ type: 'output_text', text: 'Counting.' }] },
      ],
      usage: { input_tokens: 7, output_tokens: 3 },
    })
    expect(r).toMatchObject({ text: 'Counting.', toolCalls: [{ id: 'fc1', name: 'count', arguments: { table: 'spans' } }], finish: 'tool_calls', usage: { inputTokens: 7, outputTokens: 3 } })
    expect(normaliseWorkersAi({ output: [], status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }).finish).toBe('length')
  })
})
