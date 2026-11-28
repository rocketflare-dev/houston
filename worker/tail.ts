// GET /api/tail?project=<id|slug>: the live tail's WebSocket (protocol: worker/lib/tail/protocol.ts), handed to the
// project's Tail object (worker/tail-do.ts). Session required (the app's requireUser runs first); a browser upgrade
// from another origin is refused, since cookies ride along on cross-site WebSocket handshakes.
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { COOKIE, type AppEnv } from './auth/session'
import { sha256Hex } from './lib/auth-utils'
import { getProject } from './lib/projects'

export const tail = new Hono<AppEnv>()

/** A handshake from a page on another origin. No Origin = not a browser (still needs the cookie). */
export const foreignOrigin = (origin: string | undefined, requestUrl: string) => !!origin && origin !== new URL(requestUrl).origin

tail.get('/', async (c) => {
  if (foreignOrigin(c.req.header('origin'), c.req.url)) return c.json({ error: 'forbidden' }, 403)
  const ref = c.req.query('project')
  const p = ref ? await getProject(c.env.DB, ref) : null
  if (!p) return c.json({ error: ref ? 'project_not_found' : 'project_required' }, ref ? 404 : 400)
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'upgrade_required' }, 426)
  // the object checks the session again on its alarm, so a sign-out or a disabled user ends the tail
  const headers = new Headers(c.req.raw.headers)
  headers.set('x-tail-project', p.id)
  headers.set('x-tail-session', await sha256Hex(getCookie(c, COOKIE) ?? ''))
  return c.env.TAIL.getByName(p.id).fetch(new Request(c.req.raw, { headers }))
})
