import { describe, expect, it } from 'vitest'
import { ALL_PROJECTS, decideProject, type ProjectDecision, type ProjectInput, type ProjectPage } from './project-scope.ts'
import { isSlug, slugify } from './slug.ts'

it('every project can’t be mistaken for one', () => {
  expect(isSlug(ALL_PROJECTS)).toBe(false)
  expect(slugify(ALL_PROJECTS)).toBe('')
})

describe('decideProject', () => {
  const PAGES: ProjectPage[] = ['list', 'one', 'item']
  const projects = ['shop', 'billing']
  /** Not switched unless `previous` says so. */
  const decide = (o: Partial<ProjectInput>) => {
    const stored = o.stored === undefined ? 'shop' : o.stored
    return decideProject({ page: 'one', url: null, previous: stored, projects, ...o, stored })
  }

  describe.each(PAGES)('one project selected, on a page of kind %s', (page) => {
    it('writes the selection into a URL that names none', () => {
      expect(decide({ page })).toEqual({ show: 'shop', url: 'shop' })
    })
    it('has nothing to do once they agree', () => {
      expect(decide({ page, url: 'shop' })).toEqual({ show: 'shop' })
    })
    it('opens a link’s project at once, and selects it', () => {
      expect(decide({ page, url: 'billing' })).toEqual({ show: 'billing', store: 'billing' })
    })
    it('rewrites the URL on a switch', () => {
      expect(decide({ page, url: 'shop', stored: 'billing', previous: 'shop' })).toEqual({ show: 'billing', url: 'billing' })
    })
    it('replaces an unknown project in the URL', () => {
      expect(decide({ page, url: 'gone' })).toEqual({ show: 'shop', url: 'shop' })
    })
  })

  describe('the project list still loading', () => {
    it('shows the selection when the URL agrees or names none', () => {
      expect(decide({ projects: [] })).toEqual({ show: 'shop' })
      expect(decide({ projects: [], url: 'shop' })).toEqual({ show: 'shop' })
      expect(decide({ page: 'list', projects: [], stored: '*' })).toEqual({ show: '*' })
    })
    it.each(PAGES)('shows nothing yet for a link to another project (%s)', (page) => {
      expect(decide({ page, projects: [], url: 'billing' })).toEqual({ show: null })
      expect(decide({ page, projects: [], url: 'billing', stored: '*' })).toEqual({ show: null })
    })
    it('shows nothing yet, and doesn’t ask, where one project is needed', () => {
      expect(decide({ projects: [], stored: '*' })).toEqual({ show: null })
      expect(decide({ projects: [], stored: '*', url: '*' })).toEqual({ show: null })
    })
    it('doesn’t take its arrival for a switch: the link still wins', () => {
      expect(decide({ url: 'billing', previous: null })).toEqual({ show: 'billing', store: 'billing' })
      // the remembered project was deleted, and the first one took its place
      expect(decide({ url: 'billing', previous: 'gone' })).toEqual({ show: 'billing', store: 'billing' })
    })
    it('decides nothing without a selection', () => {
      expect(decide({ projects: [], stored: null })).toEqual({ show: null })
      expect(decide({ stored: null, url: 'gone' })).toEqual({ show: null })
    })
  })

  describe('a list, with every project', () => {
    const page = 'list'
    it('shows them all, and says so in the URL', () => {
      expect(decide({ page, stored: '*' })).toEqual({ show: '*', url: '*' })
      expect(decide({ page, stored: '*', url: '*' })).toEqual({ show: '*' })
      expect(decide({ page, stored: '*', url: 'gone' })).toEqual({ show: '*', url: '*' })
    })
    it('switches to all and back', () => {
      expect(decide({ page, url: 'shop', stored: '*', previous: 'shop' })).toEqual({ show: '*', url: '*' })
      expect(decide({ page, url: '*', stored: 'shop', previous: '*' })).toEqual({ show: 'shop', url: 'shop' })
    })
    it('selects all of them from a link, or on the way back to one', () => {
      expect(decide({ page, url: '*' })).toEqual({ show: '*', store: '*' })
    })
    it('narrows to the project a link names', () => {
      expect(decide({ page, stored: '*', url: 'billing' })).toEqual({ show: 'billing', store: 'billing' })
    })
  })

  describe('a one-project page, with every project selected', () => {
    it('asks for one when the URL names none that exists', () => {
      expect(decide({ stored: '*' })).toEqual({ show: null, pick: true, url: '*' })
      expect(decide({ stored: '*', url: '*' })).toEqual({ show: null, pick: true })
      expect(decide({ stored: '*', url: 'gone' })).toEqual({ show: null, pick: true, url: '*' })
    })
    it('asks when all of them are selected on it', () => {
      expect(decide({ url: 'shop', stored: '*', previous: 'shop' })).toEqual({ show: null, pick: true, url: '*' })
    })
    it('shows the one picked', () => {
      expect(decide({ url: '*', stored: 'billing', previous: '*' })).toEqual({ show: 'billing', url: 'billing' })
    })
    it('selects the project a link names', () => {
      expect(decide({ stored: '*', url: 'billing' })).toEqual({ show: 'billing', store: 'billing' })
    })
    it('keeps the selected project on a link to all of them', () => {
      expect(decide({ url: '*' })).toEqual({ show: 'shop', url: 'shop' })
    })
  })

  describe('an item, with every project selected', () => {
    const page = 'item'
    it('shows the item’s project and keeps the selection', () => {
      expect(decide({ page, stored: '*', url: 'billing' })).toEqual({ show: 'billing' })
    })
    it('stays on the item when all of them are selected on it', () => {
      expect(decide({ page, url: 'shop', stored: '*', previous: 'shop' })).toEqual({ show: 'shop' })
    })
    it('goes back to the list of all of them', () => {
      expect(decide({ page, stored: '*', url: 'billing' }).store).toBeUndefined()
      expect(decide({ page: 'list', stored: '*', url: '*' })).toEqual({ show: '*' })
    })
    it('asks for the project when the URL names none that exists', () => {
      expect(decide({ page, stored: '*' })).toEqual({ show: null, pick: true, url: '*' })
      expect(decide({ page, stored: '*', url: '*' })).toEqual({ show: null, pick: true })
      expect(decide({ page, stored: '*', url: 'gone' })).toEqual({ show: null, pick: true, url: '*' })
    })
  })

  describe('whatever the input', () => {
    const refs = [null, '*', 'shop', 'billing', 'gone']
    const inputs: ProjectInput[] = PAGES.flatMap((page) =>
      refs.flatMap((url) => refs.flatMap((stored) => refs.flatMap((previous) => [projects, []].map((projects) => ({ page, url, stored, previous, projects }))))),
    )
    /** The state after the page has acted on a decision. */
    const after = (i: ProjectInput, d: ProjectDecision): ProjectInput => ({ ...i, url: d.url ?? i.url, stored: d.store ?? i.stored, previous: i.stored })

    it('shows every project only on a list', () => {
      for (const i of inputs) if (i.page !== 'list') expect(decideProject(i).show).not.toBe('*')
    })
    it('settles in one step, on what it showed first', () => {
      for (const i of inputs) {
        const d = decideProject(i)
        const next = decideProject(after(i, d))
        // `gone` stays selected only until the list has loaded (store/session.ts)
        if (i.stored === 'gone') continue
        expect({ i, show: next.show, pick: next.pick }).toEqual({ i, show: d.show, pick: d.pick })
        expect({ i, store: next.store, url: next.url }).toEqual({ i, store: undefined, url: undefined })
      }
    })
  })
})
