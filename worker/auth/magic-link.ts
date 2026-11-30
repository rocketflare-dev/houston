import { Hono } from 'hono'
import { inviteEmail, magicLinkEmail, sendEmail } from '../email'
import { appOrigin, isDevMode, isValidEmail, magicLinksOn } from '../lib/auth-utils'
import { issueLink, pruneLinks, redeemLink } from '../lib/magic-links'
import { authLimit } from '../lib/rate-limit'
import { createSession } from './session'

export const emailEnabled = (env: Env) => !!env.RESEND_API_KEY || isDevMode(env.APP_URL)

/** Emails the link, or in dev without a Resend key logs it. Failures are logged, never shown to the requester. */
export async function deliverLink(env: Env, requestUrl: string, email: string, token: string, invited = false) {
  const link = `${appOrigin(env.APP_URL, requestUrl)}/auth/verify?token=${token}`
  if (!env.RESEND_API_KEY) {
    console.log(`[dev] sign-in link for ${email}: ${link}`)
    return
  }
  try {
    await sendEmail(env, { to: email, ...magicLinkEmail(link, invited) })
  } catch (e) {
    console.error('sign-in email failed', e)
  }
}

/**
 * An invite without a link (magic links off): it says where to sign in instead (Google). Logged in dev without a Resend
 * key. true when it went out (or was logged).
 */
export async function deliverInvite(env: Env, requestUrl: string, email: string): Promise<boolean> {
  const login = `${appOrigin(env.APP_URL, requestUrl)}/login`
  if (!env.RESEND_API_KEY) {
    console.log(`[dev] invite for ${email}: sign in at ${login}`)
    return true
  }
  try {
    await sendEmail(env, { to: email, ...inviteEmail(login) })
    return true
  } catch (e) {
    console.error('invite email failed', e)
    return false
  }
}

export const magicLink = new Hono<{ Bindings: Env }>()

// MAGIC_LINKS_ENABLED=false: both routes are gone (404, like any unknown route)
magicLink.use('*', async (c, next) => {
  if (!magicLinksOn(c.env.MAGIC_LINKS_ENABLED)) return c.json({ error: 'not_found' }, 404)
  await next()
})

// Invite only: every valid address gets the same reply, sent or not, so nobody can tell who has an account.
// Sending happens after the response so its timing doesn't tell either.
// AUTH_LIMIT per IP (429): the same for every address, so it tells nothing about accounts.
magicLink.post('/', async (c) => {
  const limited = await authLimit(c.env, c.req.raw)
  if (limited) return limited
  const body = await c.req.json<{ email?: unknown; returnTo?: unknown }>().catch(() => ({}) as { email?: unknown; returnTo?: unknown })
  if (!isValidEmail(body.email)) return c.json({ error: 'invalid_email' }, 400)
  if (!emailEnabled(c.env)) return c.json({ error: 'email_disabled' }, 503)
  const email = body.email
  const returnTo = typeof body.returnTo === 'string' ? body.returnTo : null
  const work = issueLink(c.env.DB, { email, returnTo, adminEmail: c.env.ADMIN_EMAIL, cooldown: !isDevMode(c.env.APP_URL) })
    .then(async (token) => {
      if (token) await deliverLink(c.env, c.req.url, email.trim().toLowerCase(), token)
    })
    .then(() => pruneLinks(c.env.DB))
    .catch((e) => console.error('sign-in link failed', e))
  c.executionCtx.waitUntil(work)
  return c.json({ ok: true })
})

// The link opens a page that POSTs the token, so mail scanners that follow links can't use it up.
magicLink.post('/verify', async (c) => {
  const { token } = await c.req.json<{ token?: unknown }>().catch(() => ({}) as { token?: unknown })
  const r = await redeemLink(c.env.DB, token)
  if (typeof r === 'string') return c.json({ error: r }, 400)
  await createSession(c, r.userId)
  return c.json({ ok: true, returnTo: r.returnTo })
})
