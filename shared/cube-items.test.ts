import { describe, expect, it } from 'vitest'
import { groupByOwner, ownerLabel, scopeOf } from './cube-items.ts'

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
