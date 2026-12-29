// whoami. The CLI's own profile, token and default project have no counterpart here.
import type { User } from '../../../../shared/types'
import { tool } from '../tool'

export const authTools = [
  tool({
    name: 'whoami',
    title: 'Who am I',
    description: 'The houston user you act as (email, admin or not) and the server’s address. Only needed to check the connection.',
    input: {},
    writes: false,
    run: async (api) => ({ ...(await api.request<{ user: User }>('GET', '/api/auth/me')), url: api.url }),
  }),
]
