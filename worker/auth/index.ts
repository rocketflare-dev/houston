import { Hono } from 'hono'
import { isDevMode, magicLinksOn } from '../lib/auth-utils'
import { googleConfig } from '../lib/google'
import { cliAuth } from './cli'
import { devLogin } from './dev-login'
import { google } from './google'
import { magicLink } from './magic-link'
import { currentUser, destroySession, type AppEnv } from './session'

export { requireAdmin, requireUser, type AppEnv } from './session'
export { cliTokens } from './cli'

export const auth = new Hono<AppEnv>()

auth.get('/me', async (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json({ user: await currentUser(c) })
})

/** Which sign-in methods are on. Neither is a misconfiguration nobody can sign in through: warned once per isolate. */
let warned = false
export function signInMethods(env: Env) {
  const m = { google: !!googleConfig(env), magicLinks: magicLinksOn(env.MAGIC_LINKS_ENABLED) }
  if (!m.google && !m.magicLinks && !warned) {
    warned = true
    console.warn('no sign-in method is configured: MAGIC_LINKS_ENABLED is false and Google sign-in is off')
  }
  return m
}

// what the sign-in page offers; `warning` when nothing is; `devLogin` in local dev only
auth.get('/config', (c) => {
  const m = signInMethods(c.env)
  return c.json({ ...m, ...(isDevMode(c.env.APP_URL) && { devLogin: true }), ...(!m.google && !m.magicLinks && { warning: 'no_sign_in_method' }) })
})

auth.route('/magic-link', magicLink)
auth.route('/google', google)
auth.route('/dev-login', devLogin) // local dev only, 404 elsewhere
auth.route('/cli', cliAuth) // houston login (device code)

auth.post('/logout', async (c) => {
  await destroySession(c)
  return c.json({ ok: true })
})
