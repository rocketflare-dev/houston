import { expect, it } from 'vitest'
import { ALL_PROJECTS } from './project-scope.ts'
import { isSlug, slugify } from './slug.ts'

it('every project can’t be mistaken for one', () => {
  expect(isSlug(ALL_PROJECTS)).toBe(false)
  expect(slugify(ALL_PROJECTS)).toBe('')
})
