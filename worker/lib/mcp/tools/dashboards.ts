// Dashboards and notebooks: list and get.
import { itemsQuery } from '../../../../shared/cube-items'
import { enc, flag, text, tool } from '../tool'

const listArgs = {
  project: text('only this project’s').optional(),
  mine: flag('only the user’s own').optional(),
  others: flag('only other people’s').optional(),
  cross: flag('only cross-project ones').optional(),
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
]
