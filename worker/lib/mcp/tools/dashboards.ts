// Dashboards and notebooks: list, get, create, update, delete; dashboards also reset. Which projects one covers is
// stored with it: project, or cross for every one.
import { itemBody, itemsQuery } from '../../../../shared/cube-items'
import { ToolError } from '../errors'
import { enc, flag, json, ON_REQUEST, text, tool } from '../tool'

const listArgs = {
  project: text('only this project’s').optional(),
  mine: flag('only the user’s own').optional(),
  others: flag('only other people’s').optional(),
  cross: flag('only cross-project ones').optional(),
}

/** create, update and delete: the same for both kinds. `config`: what is in one. */
function writes(kind: 'dashboards' | 'notebooks', one: 'dashboard' | 'notebook', config: string, o: { created: string; undeletable?: string }) {
  const id = text(`from ${kind}_list`)
  return [
    tool({
      name: `${kind}_create`,
      title: `Create a ${one}`,
      description: `Creates a ${one}. With project it shows that project only; without, every project. ${o.created} ${ON_REQUEST}`,
      input: {
        name: text('its name'),
        description: text('a line on what it shows').optional(),
        config: json(`${config} (default: empty)`).optional(),
        project: text('this project only').optional(),
        cross: flag('every project (the default), instead of project').optional(),
      },
      writes: true,
      run: (api, a) => api.request('POST', `/api/${kind}`, { body: itemBody(a.project, a) }),
    }),
    tool({
      name: `${kind}_update`,
      title: `Change a ${one}`,
      description: `Changes a ${one}’s name, description, config or scope: only what is given. config replaces the whole of it, so start from the one ${kind}_get gives (never from an answer that was cut). Without project or cross it keeps covering what it did. ${ON_REQUEST}`,
      input: {
        id,
        name: text('new name').optional(),
        description: text('new description').optional(),
        config: json(`the whole new config: ${config}`).optional(),
        project: text('make it this project’s only').optional(),
        cross: flag('make it cover every project').optional(),
      },
      writes: true,
      destructive: true,
      idempotent: true,
      run: async (api, a) => {
        const body = itemBody(a.project, a)
        if (!Object.keys(body).length) throw new ToolError('invalid_arguments', 'Nothing to change.', 'Give name, description, config, project or cross.')
        return api.request('PATCH', `/api/${kind}/${enc(a.id)}`, { body })
      },
    }),
    tool({
      name: `${kind}_delete`,
      title: `Delete a ${one}`,
      description: `Deletes a ${one} for good${o.undeletable ?? ''}. ${ON_REQUEST}`,
      input: { id },
      writes: true,
      destructive: true,
      idempotent: true,
      run: (api, a) => api.request('DELETE', `/api/${kind}/${enc(a.id)}`),
    }),
  ]
}

export const dashboardTools = [
  tool({
    name: 'dashboards_list',
    title: 'Dashboards',
    description: 'The team’s dashboards, the user’s own (mine) and everyone else’s (others): name, scope and owner.',
    input: listArgs,
    writes: false,
    run: (api, a) => api.request('GET', '/api/dashboards', { query: itemsQuery(a.project, a) }),
  }),
  tool({
    name: 'dashboards_get',
    title: 'Dashboard',
    description: 'One dashboard with its config: the cube queries behind each chart, which cube_query runs.',
    input: { id: text('from dashboards_list, or overview for houston’s own') },
    writes: false,
    run: (api, a) => api.request('GET', `/api/dashboards/${enc(a.id)}`),
  }),
  tool({
    name: 'notebooks_list',
    title: 'Notebooks',
    description: 'The team’s notebooks (questions with their charts and answers): name, scope and owner.',
    input: listArgs,
    writes: false,
    run: (api, a) => api.request('GET', '/api/notebooks', { query: itemsQuery(a.project, a) }),
  }),
  tool({
    name: 'notebooks_get',
    title: 'Notebook',
    description: 'One notebook with its conversation and charts.',
    input: { id: text('from notebooks_list') },
    writes: false,
    run: (api, a) => api.request('GET', `/api/notebooks/${enc(a.id)}`),
  }),
  ...writes('dashboards', 'dashboard', 'a drizzle-cube dashboard, { portlets: […] }, as dashboards_get shows one', {
    created: 'Try each chart’s query with cube_query first; the viewer picks the time range, so queries state none.',
    undeletable: ' (houston’s own can only be reset)',
  }),
  tool({
    name: 'dashboards_reset',
    title: 'Reset a dashboard',
    description: `Puts houston’s own dashboard back as shipped, losing the changes made to it. ${ON_REQUEST}`,
    input: { id: text('overview, or its id') },
    writes: true,
    destructive: true,
    idempotent: true,
    run: (api, a) => api.request('POST', `/api/dashboards/${enc(a.id)}/reset`),
  }),
  ...writes('notebooks', 'notebook', '{ blocks: […], messages: […] }, as notebooks_get shows one', {
    created: 'An empty one is for people to ask questions in, in the app.',
  }),
]
