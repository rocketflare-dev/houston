import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { appOrigin } from '../lib/auth-utils'
import { allowedEmail, authUrl, exchangeCode, FLOW_TTL, googleConfig, newFlow, openFlow, sealFlow, verifyIdToken, type GoogleConfig } from '../lib/google'
import { enabledUserId } from '../lib/magic-links'
import { createSession, isHttps } from './session'

/** state, nonce and the PKCE verifier between /start and /callback: signed, HttpOnly, only sent to these routes. */
const FLOW_COOKIE = 'hs_google'
const FLOW_PATH = '/api/auth/google'

type GoogleEnv = { Bindings: Env; Variables: { google: GoogleConfig } }

export const google = new Hono<GoogleEnv>()

// off unless the client id, secret and allowed domains are all set: every route 404s
google.use('*', async (c, next) => {
  const cfg = googleConfig(c.env)
  if (!cfg) return c.json({ error: 'not_found' }, 404)
  c.set('google', cfg)
  await next()
})

const redirectUri = (c: Context<GoogleEnv>) => `${appOrigin(c.env.APP_URL, c.req.url)}/api/auth/google/callback`

google.get('/start', async (c) => {
  const cfg = c.get('google')
  const flow = newFlow(c.req.query('returnTo'))
  setCookie(c, FLOW_COOKIE, await sealFlow(flow, cfg.clientSecret), {
    httpOnly: true,
    secure: isHttps(c),
    sameSite: 'Lax', // sent on Google's top-level redirect back
    path: FLOW_PATH,
    maxAge: FLOW_TTL / 1000,
  })
  c.header('Cache-Control', 'no-store')
  return c.redirect(await authUrl(cfg, flow, redirectUri(c)), 302)
})

/**
 * Errors go back to /login?error=: google_failed (anything that went wrong on the way), google_cancelled (the person
 * said no at Google), google_refused (wrong domain, unverified, no such user or disabled: one answer for all, so it
 * doesn't tell who has an account).
 */
google.get('/callback', async (c) => {
  const cfg = c.get('google')
  const flow = await openFlow(getCookie(c, FLOW_COOKIE), cfg.clientSecret)
  deleteCookie(c, FLOW_COOKIE, { path: FLOW_PATH, secure: isHttps(c), httpOnly: true, sameSite: 'Lax' })
  c.header('Cache-Control', 'no-store')
  const back = (error: string, why?: string) => {
    if (why) console.warn(`google sign-in refused: ${why}`)
    const q = new URLSearchParams({ error })
    if (flow && flow.returnTo !== '/') q.set('returnTo', flow.returnTo)
    return c.redirect(`/login?${q}`, 302)
  }
  const { state, code, error } = c.req.query()
  if (!flow) return back('google_failed', 'no or expired flow cookie')
  if (state !== flow.state) return back('google_failed', 'state mismatch')
  if (error) return back(error === 'access_denied' ? 'google_cancelled' : 'google_failed', error === 'access_denied' ? undefined : `google error ${error}`)
  if (!code) return back('google_failed', 'no code')

  const uri = redirectUri(c)
  const idToken = await exchangeCode(cfg, code, flow.verifier, uri).catch((e) => (console.error('google token exchange', e), null))
  if (!idToken) return back('google_failed', 'code exchange')
  const claims = await verifyIdToken(idToken, { clientId: cfg.clientId, nonce: flow.nonce }).catch((e) => (console.error('google id token', e), 'jwks' as const))
  if (typeof claims === 'string') return back('google_failed', claims)

  const email = allowedEmail(claims, cfg.domains)
  if (!email) return back('google_refused', 'unverified or not an allowed domain')
  const userId = await enabledUserId(c.env.DB, email, c.env.ADMIN_EMAIL)
  if (!userId) return back('google_refused', 'no enabled user')
  await createSession(c, userId)
  return c.redirect(flow.returnTo, 302)
})
