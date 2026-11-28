import { describe, expect, it } from 'vitest'
import { ask, friendlyReason, jsonInText, tidyArgs, validate } from './ask'
import type { ModelRequest, ModelResult, RunModel } from '../model'
import type { PromptInput } from './prompt'

const NOW = Date.UTC(2026, 10, 28, 14, 30)
const input: PromptInput = { question: 'q', now: NOW, timeZone: 'UTC', facets: [], keys: [] }
const good = { signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'severity', op: 'in', value: ['ERROR', 'FATAL'] }], search: '', agg: null, groupBy: [], explanation: 'Errors.' }

/** A fake runModel answering from a list, recording requests. */
function fake(...answers: Partial<ModelResult>[]): RunModel & { reqs: ModelRequest[] } {
  const reqs: ModelRequest[] = []
  const run = async (r: ModelRequest) => {
    reqs.push(r)
    const a = answers[reqs.length - 1] ?? answers[answers.length - 1]
    return { model: r.model, text: '', toolCalls: [], ms: 10, ...a }
  }
  return Object.assign(run, { reqs })
}
const call = (args: unknown) => ({ toolCalls: [{ name: 'build_query', arguments: args }] })

describe('tidyArgs', () => {
  it('drops nones and the explanation, and defaults filters', () => {
    const t = tidyArgs({ ...good, filters: undefined, agg: null, groupBy: [], search: '' }, NOW)
    expect(t).toEqual({ input: { signal: 'logs', timeRange: { last: '1h' }, filters: [] }, explanation: 'Errors.' })
  })

  it('turns ISO times into epoch ms, and an open end into now', () => {
    const t = tidyArgs({ signal: 'logs', timeRange: { from: '2026-11-28T09:00:00-05:00', to: '2026-11-28T10:00:00-05:00' } }, NOW)
    expect('input' in t && t.input.timeRange).toEqual({ from: Date.UTC(2026, 10, 28, 14), to: Date.UTC(2026, 10, 28, 15) })
    const open = tidyArgs({ signal: 'logs', timeRange: { from: '2026-11-28T09:00:00Z', to: null } }, NOW)
    expect('input' in open && open.input.timeRange).toEqual({ from: Date.UTC(2026, 10, 28, 9), to: NOW })
  })

  it('fixes the usual slips: numeric strings, eq with a list, in with one value, exists as text', () => {
    const t = tidyArgs(
      {
        signal: 'spans',
        timeRange: '15m',
        filters: [
          { field: 'http_status', op: 'gte', value: '500' },
          { field: 'service', op: 'eq', value: ['a', 'b'] },
          { field: 'status', op: 'in', value: 'ERROR' },
          { field: 'parent_span_id', op: 'exists', value: 'false' },
          { field: 'attr.code', op: 'eq', value: '42' },
        ],
      },
      NOW,
    )
    expect('input' in t && t.input).toMatchObject({
      timeRange: { last: '15m' },
      filters: [
        { field: 'http_status', op: 'gte', value: 500 },
        { field: 'service', op: 'in', value: ['a', 'b'] },
        { field: 'status', op: 'in', value: ['ERROR'] },
        { field: 'parent_span_id', op: 'exists', value: false },
        // attributes keep the type the model chose
        { field: 'attr.code', op: 'eq', value: '42' },
      ],
    })
  })

  it('unwraps a query nested one level down, and parses a JSON string', () => {
    expect(tidyArgs({ query: { signal: 'logs', timeRange: { last: '1h' } }, explanation: 'x' }, NOW)).toMatchObject({ input: { signal: 'logs' }, explanation: 'x' })
    expect(tidyArgs(JSON.stringify(good), NOW)).toMatchObject({ input: { signal: 'logs' } })
    expect(tidyArgs('nope', NOW)).toHaveProperty('error')
    expect(tidyArgs([1], NOW)).toHaveProperty('error')
  })
})

describe('refusals', () => {
  it('tidyArgs returns the reason when unanswerable is set, and ignores a null one', () => {
    expect(tidyArgs({ ...good, unanswerable: '  Not about this telemetry.  ' }, NOW)).toEqual({ refused: 'Not about this telemetry.' })
    expect(tidyArgs({ query: { signal: 'logs' }, unanswerable: 'No billing data.' }, NOW)).toEqual({ refused: 'No billing data.' })
    expect(tidyArgs({ ...good, unanswerable: null }, NOW)).toMatchObject({ input: { signal: 'logs' } })
    expect(tidyArgs({ ...good, unanswerable: '' }, NOW)).toMatchObject({ input: { signal: 'logs' } })
  })

  it('ask passes the reason through without a repair round', async () => {
    const run = fake(call({ ...good, filters: [{ field: 'nope', op: 'eq', value: 1 }], unanswerable: 'That is about the weather.' }))
    expect(await ask(run, '@cf/x/y', input)).toMatchObject({ ok: false, outcome: 'refused', reason: 'That is about the weather.', issues: [] })
    expect(run.reqs).toHaveLength(1)
  })

  it('a refusal on the repair round is a refusal too', async () => {
    const run = fake(call({ ...good, filters: [{ field: 'nope', op: 'eq', value: 1 }] }), call({ ...good, unanswerable: 'No such data.' }))
    expect(await ask(run, '@cf/x/y', input)).toMatchObject({ ok: false, outcome: 'refused', reason: 'No such data.' })
  })
})

describe('validate', () => {
  it('accepts a valid query, canonicalises aliases and drops limit', () => {
    const v = validate({ signal: 'spans', timeRange: { last: '1h' }, filters: [{ field: 'attr.http.route', op: 'eq', value: '/x' }] })
    expect(v).toEqual({ ok: true, query: { signal: 'spans', timeRange: { last: '1h' }, filters: [{ field: 'http_route', op: 'eq', value: '/x' }] } })
  })

  it('refuses metrics, unknown fields and bad aggregates with paths', () => {
    expect(validate({ signal: 'metrics', timeRange: { last: '1h' }, filters: [] })).toMatchObject({ ok: false, issues: [{ path: 'signal' }] })
    const v = validate({ signal: 'logs', timeRange: { last: '1h' }, filters: [{ field: 'nope', op: 'eq', value: 1 }], agg: { fn: 'p95' } })
    expect(v.ok).toBe(false)
    expect(!v.ok && v.issues.map((i) => i.path)).toEqual(expect.arrayContaining(['filters.0.field', 'agg.field']))
  })
})

describe('ask', () => {
  it('asks once with the tool forced, and returns the query and explanation', async () => {
    const run = fake(call(good))
    const r = await ask(run, '@cf/x/y', input)
    expect(r).toMatchObject({ ok: true, outcome: 'ok', explanation: 'Errors.', query: { signal: 'logs', filters: good.filters } })
    expect(run.reqs).toHaveLength(1)
    expect(run.reqs[0]).toMatchObject({ model: '@cf/x/y', toolChoice: { name: 'build_query' } })
    expect(run.reqs[0].tools?.[0].name).toBe('build_query')
  })

  it('repairs once with the zod issues', async () => {
    const run = fake(call({ ...good, filters: [{ field: 'sevrity', op: 'eq', value: 'ERROR' }] }), call(good))
    const r = await ask(run, '@cf/x/y', input)
    expect(r).toMatchObject({ ok: true, outcome: 'repaired', ms: 20 })
    expect(run.reqs).toHaveLength(2)
    const msgs = run.reqs[1].messages
    expect(msgs.slice(0, 2)).toEqual(run.reqs[0].messages)
    expect(msgs[2]).toMatchObject({ role: 'assistant' })
    expect(msgs[2].content).toContain('sevrity')
    expect(msgs[3].role).toBe('user')
    expect(msgs[3].content).toContain('filters.0.field: unknown field sevrity')
  })

  it('fails after one repair with a plain reason', async () => {
    const bad = call({ ...good, filters: [{ field: 'sevrity', op: 'eq', value: 'ERROR' }] })
    const run = fake(bad, bad)
    const r = await ask(run, '@cf/x/y', input)
    expect(run.reqs).toHaveLength(2)
    expect(r).toMatchObject({ ok: false, outcome: 'failed' })
    expect(!r.ok && r.reason).toContain('sevrity')
    expect(!r.ok && r.issues).toEqual(['filters.0.field: unknown field sevrity'])
  })

  it('takes a JSON answer in the text when there is no tool call, and repairs when there is neither', async () => {
    expect(await ask(fake({ text: 'Here you go:\n```json\n' + JSON.stringify(good) + '\n```' }), '@cf/x/y', input)).toMatchObject({ ok: true, outcome: 'ok' })
    const run = fake({ text: 'I cannot help with that.' }, call(good))
    expect(await ask(run, '@cf/x/y', input)).toMatchObject({ ok: true, outcome: 'repaired' })
    expect(run.reqs[1].messages[3].content).toContain('no build_query call')
  })

  it('lets model errors through', async () => {
    const run = async () => Promise.reject(new Error('down'))
    await expect(ask(run, '@cf/x/y', input)).rejects.toThrow('down')
  })
})

describe('helpers', () => {
  it('jsonInText finds the outermost object', () => {
    expect(jsonInText('a {"x": {"y": 1}} b')).toEqual({ x: { y: 1 } })
    expect(jsonInText('none')).toBeUndefined()
  })
  it('friendlyReason names unknown fields and time trouble', () => {
    expect(friendlyReason([{ path: 'filters.0.field', message: 'unknown field foo' }])).toContain('foo')
    expect(friendlyReason([{ path: 'timeRange', message: 'to must be after from' }])).toMatch(/time range/)
  })
})
