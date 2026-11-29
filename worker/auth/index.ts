import { Hono } from 'hono'
import { googleConfig } from '../lib/google'
import { google } from './google'
import { magicLink } from './magic-link'
import { currentUser, destroySession, type AppEnv } from './session'

export { requireAdmin, requireUser, type AppEnv } from './session'

export const auth = new Hono<AppEnv>()

auth.get('/me', async (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json({ user: await currentUser(c) })
})

// what the sign-in page offers
auth.get('/config', (c) => c.json({ google: !!googleConfig(c.env) }))

auth.route('/magic-link', magicLink)
auth.route('/google', google)

auth.post('/logout', async (c) => {
  await destroySession(c)
  return c.json({ ok: true })
})
