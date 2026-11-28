import { Hono } from 'hono'
import { requireAdmin, type AppEnv } from './auth'
import { deliverLink, emailEnabled } from './auth/magic-link'
import { isValidEmail } from './lib/auth-utils'
import { issueLink } from './lib/magic-links'
import { projectAdmin } from './projects'
import { channelAdmin } from './monitors'
import { deleteUser, disableUser, enableUser, inviteUser, listUsers, setAdmin, type UserError } from './lib/users'

export const admin = new Hono<AppEnv>()

admin.use('*', requireAdmin)

const fail = (e: UserError) => ({ body: { error: e }, status: e === 'not_found' ? 404 : 409 } as const)

admin.route('/projects', projectAdmin) // settings and API keys
admin.route('/channels', channelAdmin) // notification channels (webhook secrets, addresses)

admin.get('/users', async (c) => c.json({ users: await listUsers(c.env.DB) }))

// body { email, admin? }: creates the user (if new) and sends them a sign-in link
admin.post('/users', async (c) => {
  const body = await c.req.json<{ email?: unknown; admin?: unknown }>().catch(() => ({}) as { email?: unknown; admin?: unknown })
  if (!isValidEmail(body.email)) return c.json({ error: 'invalid_email' }, 400)
  const { user, created } = await inviteUser(c.env.DB, body.email, body.admin === true)
  let sent = false
  if (emailEnabled(c.env) && !user.disabledAt) {
    const token = await issueLink(c.env.DB, { email: user.email, cooldown: false })
    if (token) {
      await deliverLink(c.env, c.req.url, user.email, token, true)
      sent = true
    }
  }
  return c.json({ user, created, sent }, created ? 201 : 200)
})

admin.post('/users/:id/admin', async (c) => {
  const { admin: on } = await c.req.json<{ admin?: unknown }>().catch(() => ({}) as { admin?: unknown })
  if (typeof on !== 'boolean') return c.json({ error: 'invalid' }, 400)
  const r = await setAdmin(c.env.DB, c.req.param('id'), on)
  if (typeof r === 'string') return c.json(fail(r).body, fail(r).status)
  return c.json({ user: r })
})

admin.post('/users/:id/disable', async (c) => {
  const r = await disableUser(c.env.DB, c.req.param('id'))
  if (typeof r === 'string') return c.json(fail(r).body, fail(r).status)
  return c.json({ user: r })
})

admin.post('/users/:id/enable', async (c) => {
  const r = await enableUser(c.env.DB, c.req.param('id'))
  if (typeof r === 'string') return c.json(fail(r).body, fail(r).status)
  return c.json({ user: r })
})

admin.delete('/users/:id', async (c) => {
  const r = await deleteUser(c.env.DB, c.req.param('id'))
  if (typeof r === 'string') return c.json(fail(r).body, fail(r).status)
  return c.json({ ok: true })
})
