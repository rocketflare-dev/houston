// Which projects a request or a page covers: one (its id or slug), or every one.

/** `?project=` for every project, where that is supported (the issue and monitor lists, Database and AI). Never a slug (`isSlug`). */
export const ALL_PROJECTS = '*'

/**
 * How a page uses the project. list: one project, or all of them. one: a single project, so with all of them selected it
 * asks for one. item: one issue or monitor, whose project the URL names; opening it from an all-projects list keeps
 * "All projects" selected.
 */
export type ProjectPage = 'list' | 'one' | 'item'

export type ProjectInput = {
  page: ProjectPage
  /** `?project=`, null when absent */
  url: string | null
  /** the switcher's selection: a slug, ALL_PROJECTS, or null before there is one */
  stored: string | null
  /** the selection when the page was last decided: a different one now means the user switched */
  previous: string | null
  /** every project's slug; empty while they load (or when there are none) */
  projects: readonly string[]
}

export type ProjectDecision = {
  /** what the page shows: a slug, ALL_PROJECTS (list pages only), or null: nothing yet, or `pick` */
  show: string | null
  /** ask for a project: all of them are selected, and this page needs one */
  pick?: true
  /** select this in the switcher */
  store?: string
  /** write this as `?project=` (replace, so back doesn't flip projects) */
  url?: string
}

/** Keeps `?project=` and the switcher in step: a link opens its project, switching rewrites the URL. */
export function decideProject({ page, url, stored, previous, projects }: ProjectInput): ProjectDecision {
  if (!projects.length) {
    // a link to another project waits for the list, rather than show the selected one first
    const usable = (url === null || url === stored) && (stored !== ALL_PROJECTS || page === 'list')
    return { show: usable ? stored : null }
  }
  const named = url !== null && (projects.includes(url) || (url === ALL_PROJECTS && page === 'list')) ? url : null
  if (page === 'item' && stored === ALL_PROJECTS && named !== null) return { show: named }
  // from nothing, or from a project that is gone, is the list arriving, not a switch
  const switched = stored !== null && previous !== stored && previous !== null && (previous === ALL_PROJECTS || projects.includes(previous))
  if (named !== null && !switched) return named === stored ? { show: named } : { show: named, store: named }
  if (stored === null) return { show: null }
  const rewrite = url === stored ? {} : { url: stored }
  return stored === ALL_PROJECTS && page !== 'list' ? { show: null, pick: true, ...rewrite } : { show: stored, ...rewrite }
}
