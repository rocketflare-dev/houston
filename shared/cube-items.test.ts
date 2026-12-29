import { describe, expect, it } from 'vitest'
import { groupByOwner, itemBody, itemsQuery, ownerLabel, scopeOf, nameFromQuestion } from './cube-items.ts'
import { CliSyntaxError } from './query/cli-filters.ts'

const row = (id: string, owner: string | null, updatedAt: number, builtin: string | null = null) => ({
  id,
  createdBy: owner ? { id: owner, email: `${owner}@example.com` } : null,
  builtin,
  updatedAt,
})

describe('groupByOwner', () => {
  const rows = [row('a', 'u1', 1), row('b', 'u2', 5), row('c', 'u1', 3), row('d', null, 0, 'overview'), row('e', null, 9)]

  it('splits by creator, newest first', () => {
    const { mine, others } = groupByOwner(rows, 'u1')
    expect(mine.map((r) => r.id)).toEqual(['c', 'a'])
    expect(others.map((r) => r.id)).toEqual(['d', 'e', 'b'])
  })

  it('puts builtin rows first in others', () => {
    expect(groupByOwner(rows, 'u2').others[0].id).toBe('d')
  })

  it('narrows to one side', () => {
    expect(groupByOwner(rows, 'u1', 'me').others).toEqual([])
    expect(groupByOwner(rows, 'u1', 'others').mine).toEqual([])
    expect(groupByOwner(rows, 'u1', 'others').others).toHaveLength(3)
  })
})

describe('labels', () => {
  it('names houston for builtin rows and the creator otherwise', () => {
    expect(ownerLabel(row('d', null, 0, 'overview'))).toBe('Houston')
    expect(ownerLabel(row('a', 'u1', 0))).toBe('u1@example.com')
  })
  it('scope follows the project', () => {
    expect(scopeOf({ project: null })).toBe('cross')
    expect(scopeOf({ project: { id: 'p', slug: 'p', name: 'P' } })).toBe('project')
  })
})

describe('nameFromQuestion', () => {
  it('keeps a short question as one line', () => {
    expect(nameFromQuestion('  why\n so  slow? ')).toBe('why so slow?')
  })

  it('cuts a long one at a word, with an ellipsis', () => {
    const n = nameFromQuestion('which services had the most errors yesterday afternoon, and were they all on the same route or not', 40)
    expect(n.length).toBeLessThanOrEqual(40)
    expect(n.endsWith('…')).toBe(true)
    expect(n).toMatch(/^which services had the most errors\S*…$/)
  })
})

describe('what the commands ask', () => {
  it('a list by scope and owner', () => {
    expect(itemsQuery(undefined, {})).toEqual({})
    expect(itemsQuery('shop', { mine: true })).toEqual({ scope: 'project', project: 'shop', owner: 'me' })
    expect(itemsQuery(undefined, { cross: true, others: true })).toEqual({ scope: 'cross', owner: 'others' })
    expect(() => itemsQuery(undefined, { mine: true, others: true })).toThrow(CliSyntaxError)
  })
  it('a body with only what is stated; null is every project', () => {
    expect(itemBody(undefined, {})).toEqual({})
    expect(itemBody(undefined, { name: 'x', description: '', cross: true })).toEqual({ name: 'x', description: '', projectId: null })
    expect(itemBody('shop', { config: { a: 1 } })).toEqual({ config: { a: 1 }, projectId: 'shop' })
    expect(() => itemBody('shop', { cross: true })).toThrow(CliSyntaxError)
  })
})
