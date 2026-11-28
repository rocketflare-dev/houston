import { describe, expect, it } from 'vitest'
import { querySchema } from './ast.ts'
import { compareText, compileMatcher, tsKey } from './match.ts'
import { FIXTURES, LOG } from './match.fixtures.ts'
import { validator } from '../otlp/validate.ts'
import { STREAM } from './ast.ts'

const parse = (f: (typeof FIXTURES)[number]) => querySchema.parse({ signal: f.signal, timeRange: { last: '5m' }, filters: f.filters ?? [], ...(f.search !== undefined && { search: f.search }) })

describe('compileMatcher: parity fixtures', () => {
  it('the fixture rows are valid stream rows', () => {
    for (const f of FIXTURES) {
      // the matcher sees what ingest validated, so the fixtures must be that shape (nulls in attributes aside)
      expect(validator(STREAM[f.signal].schema)(f.row), f.name).toBeNull()
    }
  })

  for (const f of FIXTURES)
    it(f.name, () => {
      expect(compileMatcher(parse(f))(f.row)).toBe(f.match)
    })
})

describe('compileMatcher', () => {
  it('no filters and no search match everything', () => {
    expect(compileMatcher({ signal: 'logs', filters: [] })({})).toBe(true)
  })

  it('also resolves aliases on an AST that was not normalised', () => {
    const m = compileMatcher({ signal: 'logs', filters: [{ field: 'attr.http.route', op: 'eq', value: '/orders/:id' }] })
    expect(m(LOG)).toBe(true)
  })

  it('refuses unknown fields', () => {
    expect(() => compileMatcher({ signal: 'logs', filters: [{ field: 'nope', op: 'exists' }] })).toThrow()
  })
})

describe('helpers', () => {
  it('tsKey pads the fraction so text order is time order', () => {
    expect(tsKey('2026-11-28T12:00:00Z')).toBe('2026-11-28T12:00:00.000000000Z')
    expect(tsKey('2026-11-28T12:00:00.25Z')! < tsKey('2026-11-28T12:00:00.250000001Z')!).toBe(true)
    expect(tsKey('2026-11-28')).toBeNull()
  })

  it('compareText orders by code point', () => {
    expect(compareText('a', 'B')).toBeGreaterThan(0)
    expect(compareText('😀', '￿')).toBeGreaterThan(0)
    expect(compareText('ab', 'abc')).toBeLessThan(0)
    expect(compareText('x', 'x')).toBe(0)
  })
})
