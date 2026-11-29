// Command-line sign-in, device-code style (works over SSH and in containers: nothing listens on the CLI's machine).
//   POST /api/auth/cli/start   { name? }        → { deviceCode, userCode, verifyUrl, expiresAt, interval }  (public)
//   GET  /api/auth/cli/pending ?code=           → what waits under a code, for the confirm page       (cookie session)
//   POST /api/auth/cli/confirm { code }         → binds the login to the signed-in user          (cookie, same origin)
//   POST /api/auth/cli/poll    { deviceCode }   → { status: pending } until confirmed, then { status: ok, token, user } once
// Errors: invalid (unknown code), expired, used. Token list and revoke (/api/cli-tokens) are below, behind requireUser.
import { Hono, type Context } from 'hono'
import { appOrigin } from '../lib/auth-utils'
import { cleanName, confirmLogin, listTokens, lookupLogin, pollLogin, revokeToken, startLogin } from '../lib/cli-tokens'
import { authenticate, type AppEnv } from './session'

export const cliAuth = new Hono<AppEnv>()

const json = <T,>(c: Context) => c.req.json<T>().catch(() => ({}) as T)

cliAuth.post('/start', async (c) => {
  const { name } = await json<{ name?: unknown }>(c)
  const login = await startLogin(c.env.DB, cleanName(name))
  if (!login) return c.json({ error: 'busy', message: 'Too many sign-ins are pending. Try again in a few minutes.' }, 503)
  c.header('Cache-Control', 'no-store')
  const verifyUrl = `${appOrigin(c.env.APP_URL, c.req.url)}/cli?code=${login.userCode}`
  return c.json({ ...login, verifyUrl })
})

cliAuth.post('/poll', async (c) => {
  const { deviceCode } = await json<{ deviceCode?: unknown }>(c)
  const r = await pollLogin(c.env.DB, deviceCode)
  c.header('Cache-Control', 'no-store')
  if (r.status === 'pending') return c.json({ status: 'pending' })
  if (r.status === 'ok') return c.json({ status: 'ok', token: r.token.token, tokenId: r.token.id, name: r.token.name, expiresAt: r.token.expiresAt, user: r.user })
  return c.json({ error: r.status }, 400)
})

/** The confirm page's calls: a browser session only (a CLI token can't approve another login). */
const sessionOnly = async (c: Context<AppEnv>) => {
  const a = await authenticate(c)
  return a?.auth.via === 'session' ? a.user : null
}

cliAuth.get('/pending', async (c) => {
  const user = await sessionOnly(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  const p = await lookupLogin(c.env.DB, c.req.query('code'))
  if (typeof p === 'string') return c.json({ error: p }, 400)
  return c.json({ login: p })
})

cliAuth.post('/confirm', async (c) => {
  // stricter than the app-wide check: the Origin must be present and ours
  if (c.req.header('origin') !== new URL(c.req.url).origin) return c.json({ error: 'forbidden' }, 403)
  const user = await sessionOnly(c)
  if (!user) return c.json({ error: 'unauthorized' }, 401)
  const { code } = await json<{ code?: unknown }>(c)
  const p = await confirmLogin(c.env.DB, code, user.id)
  if (typeof p === 'string') return c.json({ error: p }, 400)
  return c.json({ ok: true, login: p })
})

/** /api/cli-tokens: the signed-in user's own CLI sign-ins (behind requireUser). */
export const cliTokens = new Hono<AppEnv>()

cliTokens.get('/', async (c) => {
  const auth = c.get('auth')
  const tokens = await listTokens(c.env.DB, c.get('user').id)
  return c.json({ tokens: tokens.map((t) => ({ ...t, current: auth.via === 'token' && auth.tokenId === t.id })) })
})

cliTokens.delete('/:id', async (c) => ((await revokeToken(c.env.DB, c.get('user').id, c.req.param('id'))) ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404)))
