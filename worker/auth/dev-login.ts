import { Hono } from 'hono'
import { isDevMode, safeReturnTo } from '../lib/auth-utils'
import { devAdminId } from '../lib/users'
import { createSession } from './session'

/** Local dev only: signs straight in as the admin, no link. Anywhere else it is absent (404, like any unknown route). */
export const devLogin = new Hono<{ Bindings: Env }>()

devLogin.use('*', async (c, next) => {
  if (!isDevMode(c.env.APP_URL)) return c.json({ error: 'not_found' }, 404)
  await next()
})

devLogin.post('/', async (c) => {
  const body = await c.req.json<{ returnTo?: unknown }>().catch(() => ({}) as { returnTo?: unknown })
  await createSession(c, await devAdminId(c.env.DB, c.env.ADMIN_EMAIL))
  return c.json({ ok: true, returnTo: safeReturnTo(typeof body.returnTo === 'string' ? body.returnTo : null) })
})
