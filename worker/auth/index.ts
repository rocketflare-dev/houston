import { Hono } from 'hono'
import { magicLink } from './magic-link'
import { currentUser, destroySession, type AppEnv } from './session'

export { requireAdmin, requireUser, type AppEnv } from './session'

export const auth = new Hono<AppEnv>()

auth.get('/me', async (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json({ user: await currentUser(c) })
})

auth.route('/magic-link', magicLink)

auth.post('/logout', async (c) => {
  await destroySession(c)
  return c.json({ ok: true })
})
