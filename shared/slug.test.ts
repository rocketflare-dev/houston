import { describe, expect, it } from 'vitest'
import { isSlug, slugify } from './slug.ts'

describe('slugify', () => {
  it('makes valid slugs', () => {
    for (const n of ['My App', '  Café  Backend!! ', 'a'.repeat(80), 'x--y', 'Ünïcödé 2'])
      expect(isSlug(slugify(n)), n).toBe(true)
  })
  it('is empty when nothing is left', () => {
    expect(slugify('!!!')).toBe('')
    expect(isSlug('')).toBe(false)
  })
  it('rejects bad slugs', () => {
    for (const s of ['-a', 'a-', 'A', 'a b', 'a_b', 'a'.repeat(49)]) expect(isSlug(s), s).toBe(false)
  })
})
