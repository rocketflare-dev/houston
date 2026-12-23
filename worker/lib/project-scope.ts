// `?project=` on the API: one project (its id or slug) on nearly every route, or every one (`*`) on the lists that take it.
import type { Context, MiddlewareHandler } from 'hono'
import { ALL_PROJECTS } from '../../shared/project-scope'
import type { ProjectRef } from '../../shared/types'
import type { AppEnv } from '../auth'
import { getProject, listProjectRefs } from './projects'

/** A router whose routes work in one project. */
export type ProjectEnv = AppEnv & { Variables: AppEnv['Variables'] & { projectId: string } }

/** The request's one project, or the error to answer: 400 when it names none (or every one), 404 when there is no such. */
export async function projectOf(c: Context): Promise<ProjectRef | Response> {
  const ref = c.req.query('project')
  if (!ref) return c.json({ error: 'project_required' }, 400)
  if (ref === ALL_PROJECTS) return c.json({ error: 'project_required', message: 'This works in one project, not in all of them.' }, 400)
  const p = await getProject(c.env.DB, ref)
  return p ? { id: p.id, name: p.name, slug: p.slug } : c.json({ error: 'project_not_found' }, 404)
}

/** The projects of a list that also takes `*` (none when there are no projects), or projectOf's error. */
export async function projectsOf(c: Context): Promise<ProjectRef[] | Response> {
  if (c.req.query('project') === ALL_PROJECTS) return listProjectRefs(c.env.DB)
  const p = await projectOf(c)
  return p instanceof Response ? p : [p]
}

/** Every route after it: an existing project, as `projectId`. */
export const requireProject: MiddlewareHandler<ProjectEnv> = async (c, next) => {
  const p = await projectOf(c)
  if (p instanceof Response) return p
  c.set('projectId', p.id)
  await next()
}
