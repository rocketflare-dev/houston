import { describe, expect, it } from 'vitest'
import { historyOf, renderEvent, resultSummary, sseEvents, transcript, type AgentEvent } from './notebook.ts'

async function collect(chunks: string[]) {
  const out: AgentEvent[] = []
  for await (const e of sseEvents((async function* () {
    for (const c of chunks) yield new TextEncoder().encode(c)
  })()))
    out.push(e)
  return out
}

describe('sseEvents', () => {
  it('reads data blocks split anywhere across chunks', async () => {
    const out = await collect(['data: {"type":"text_delta","da', 'ta":"Hi"}\n\ndata: {"type":"done","data":{}}\n', '\n'])
    expect(out).toEqual([
      { type: 'text_delta', data: 'Hi' },
      { type: 'done', data: {} },
    ])
  })

  it('skips comments, blank and broken blocks, and keeps a last block without a blank line', async () => {
    expect(await collect([': ping\n\ndata: nope\n\n\n\ndata: {"type":"error","data":{"message":"x"}}'])).toEqual([{ type: 'error', data: { message: 'x' } }])
  })
})

describe('transcript', () => {
  it('builds the assistant message and the blocks the notebook page stores', () => {
    const t = transcript('why?', 1000)
    for (const e of [
      { type: 'text_delta', data: 'Looking. ' },
      { type: 'tool_use_start', data: { id: 'c1', name: 'execute_query' } },
      { type: 'tool_use_result', data: { id: 'c1', name: 'execute_query', input: { measures: ['Spans.count'] }, result: '{}' } },
      { type: 'add_portlet', data: { id: 'b1', title: 'Spans', query: '{}', chartType: 'bar' } },
      { type: 'update_portlet', data: { id: 'b1', title: 'Spans by service' } },
      { type: 'add_markdown', data: { id: 'b2', content: 'All fine.' } },
      { type: 'text_delta', data: 'Done.' },
    ])
      t.apply(e)
    expect(t.user).toMatchObject({ role: 'user', content: 'why?' })
    expect(t.reply).toMatchObject({ role: 'assistant', content: 'Looking. Done.', toolCalls: [{ id: 'c1', name: 'execute_query', status: 'complete' }] })
    expect(t.blocks).toEqual([
      { id: 'b1', type: 'portlet', title: 'Spans by service', query: '{}', chartType: 'bar' },
      { id: 'b2', type: 'markdown', content: 'All fine.' },
    ])
  })

  it('keeps a stream error on the reply', () => {
    const t = transcript('q')
    t.apply({ type: 'error', data: { message: 'model down' } })
    expect(t.reply.error).toBe('model down')
  })
})

describe('rendering', () => {
  it('summarises a query result by its row count and first rows', () => {
    const s = resultSummary('execute_query', '{"rowCount":2,"data":[{"Spans.service":"api","Spans.count":3}]}\n[IMPORTANT: …]', false)
    expect(s).toContain('2 rows')
    expect(s).toContain('service=api')
  })

  it('shows tool errors by their first line', () => {
    expect(resultSummary('execute_query', 'Query execution failed: bad\nmore', true)).toContain('Query execution failed: bad')
  })

  it('shows text, charts and notes, and nothing for done', () => {
    expect(renderEvent({ type: 'text_delta', data: 'Hi' })).toBe('Hi')
    expect(renderEvent({ type: 'add_portlet', data: { title: 'p95', chartType: 'line' } })).toContain('p95')
    expect(renderEvent({ type: 'done', data: {} })).toBeNull()
  })

  it('passes stored messages on as history', () => {
    expect(historyOf([{ id: 'm', role: 'assistant', content: 'a', toolCalls: [], timestamp: 0 }])).toEqual([{ role: 'assistant', content: 'a' }])
  })
})
