import { describe, expect, it } from 'vitest'
import { apiFailure, errorAnswer, forTools, ToolError } from './errors'
import { capped } from './server'

describe('forTools', () => {
  it('turns flags into arguments and commands into tools', () => {
    expect(forTools('--limit: 1 to 1000')).toBe('limit: 1 to 1000')
    expect(forTools('use --since or --from/--to; --by project needs --all-projects.')).toBe('use since or from/to; by project needs all_projects.')
    expect(forTools("(or use `houston logs 'event_name?' x=1`)")).toBe('(or use `logs`)')
    expect(forTools('See `houston projects list`.')).toBe('See `projects_list`.')
    expect(forTools('`houston trace <id> --json`')).toBe('`trace`')
  })

  it('leaves other text alone', () => {
    for (const s of ['a--b', 'houston.db.query_hash', 'Houston’s own']) expect(forTools(s)).toBe(s)
  })
})

describe('an error', () => {
  it('has the API’s code and what was wrong with each part', () => {
    const e = errorAnswer(apiFailure(400, { error: 'invalid_monitor', issues: [{ path: 'threshold', message: 'too small' }] }, 'POST', '/api/monitors/test'))
    expect(e.error).toBe('invalid_monitor')
    expect(e.message).toContain('threshold: too small')
  })

  it('has a code even when the API answered with a sentence', () => {
    expect(errorAnswer(apiFailure(400, { error: 'Unknown cube Foo' }, 'POST', '/api/cube/load'))).toEqual({ error: 'invalid_query', message: 'Unknown cube Foo' })
    expect(errorAnswer(apiFailure(502, undefined, 'GET', '/api/x')).error).toBe('http_502')
  })

  it('says nothing of an unexpected one', () => {
    expect(JSON.stringify(errorAnswer(new TypeError('x is not a function')))).not.toContain('not a function')
    expect(errorAnswer(new ToolError('c', 'm'))).toEqual({ error: 'c', message: 'm' })
  })
})

it('cuts only what is over the cap', () => {
  expect(capped('abc', 3)).toBe('abc')
  expect(capped('abcdef', 3)).toMatch(/^abc\n.*3 of 6/)
})
