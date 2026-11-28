import { describe, expect, it } from 'vitest'
import { aggFields, facetWindow, fieldKind, fieldOptions, opsFor } from './fields.ts'

describe('fields', () => {
  it('columns, then attribute and resource keys from the rows; promoted keys are not repeated', () => {
    const rows = [{ attributes: { 'user.id': 'u1', 'http.route': '/x', "bad'key": 1 }, resource: { 'k8s.pod.name': 'p' } }, { attributes: null }]
    const f = fieldOptions('logs', rows)
    expect(f.slice(0, 3)).toEqual(['ts', 'service', 'severity'])
    expect(f).toContain('attr.user.id')
    expect(f).toContain('res.k8s.pod.name')
    expect(f).not.toContain('attr.http.route')
    expect(f.some((x) => x.includes("'"))).toBe(false)
    expect(f).not.toContain('project_id')
  })

  it('kinds and the ops they take', () => {
    expect(fieldKind('spans', 'duration_ns')).toBe('number')
    expect(fieldKind('spans', 'attr.db.statement')).toBe('json')
    expect(fieldKind('logs', 'nope')).toBeNull()
    expect(opsFor('number')).not.toContain('contains')
    expect(opsFor('json')).toContain('contains')
    expect(opsFor(null)).toEqual([])
  })

  it('aggregate fields: numeric fns get numbers and attributes', () => {
    const f = aggFields('spans', [], true)
    expect(f).toContain('duration_ns')
    expect(f).not.toContain('service')
    expect(aggFields('spans', [], false)).toContain('service')
    expect(aggFields('spans', [], false)).not.toContain('ts')
  })

  it('facet windows snap to cacheable sizes', () => {
    expect([facetWindow(15 * 60_000), facetWindow(3 * 3600_000), facetWindow(3 * 86400_000)]).toEqual(['1h', '24h', '7d'])
  })
})
