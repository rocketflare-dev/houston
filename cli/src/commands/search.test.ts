import { describe, expect, it } from 'vitest'
import { DEFAULT_COLUMNS } from '../../../shared/columns.ts'
import { defaultFields } from './search.ts'

describe('defaultFields', () => {
  it('uses the app defaults, the free text last', () => {
    const f = defaultFields('logs', [{ http_route: '/a', http_method: 'GET', http_status: 200, event_name: 'x.y' }])
    expect(f.at(-1)).toBe('body')
    expect(new Set(f)).toEqual(new Set(DEFAULT_COLUMNS.logs.filter((c) => c !== '@attrs')))
  })
  it('hides the HTTP columns no row has', () => {
    expect(defaultFields('logs', [{ body: 'x' }])).not.toContain('http_route')
  })
  it('adds the trace id for spans, the name last', () => {
    const f = defaultFields('spans', [])
    expect(f).toContain('trace_id')
    expect(f.at(-1)).toBe('name')
  })
})
