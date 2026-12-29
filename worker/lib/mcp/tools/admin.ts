// projects_list and channels_list for everyone; keys_list and users_list for admins. What changes them stays in the CLI
// and the app.
import { enc, flag, projectArg, projectOf, tool } from '../tool'

export const adminTools = [
  tool({
    name: 'projects_list',
    title: 'Projects',
    description: 'The projects on this server. A project’s slug is what other tools take as project.',
    input: { all: flag('admins only: with created dates').optional() },
    writes: false,
    run: (api, a) => api.request('GET', a.all ? '/api/admin/projects' : '/api/projects'),
  }),
  tool({
    name: 'channels_list',
    title: 'Notification channels',
    description: 'The channels that monitors and issue alerts are sent to: id, name and kind.',
    input: { details: flag('admins only: addresses, masked webhooks, and how much uses each').optional() },
    writes: false,
    run: (api, a) => api.request('GET', a.details ? '/api/admin/channels' : '/api/channels'),
  }),
  tool({
    name: 'keys_list',
    title: 'Ingest keys',
    description: 'A project’s ingest keys: name, prefix, when each was last used, and whether it is revoked. Never the keys themselves.',
    input: { ...projectArg },
    writes: false,
    admin: true,
    run: (api, a) => api.request('GET', `/api/admin/projects/${enc(projectOf(a))}`),
  }),
  tool({
    name: 'users_list',
    title: 'Users',
    description: 'The people who can sign in to this server: email, role, status and when they were last seen.',
    input: {},
    writes: false,
    admin: true,
    run: (api) => api.request('GET', '/api/admin/users'),
  }),
]
