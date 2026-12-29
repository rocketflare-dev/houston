// GET /api/tail?project=<id|slug>: the live tail's WebSocket (protocol: worker/lib/tail/protocol.ts), handed to the
// project's Tail object (worker/tail-do.ts). A session or a CLI token (Bearer) required: the app's requireUser runs
// first. A cookie upgrade from another origin is refused, since cookies ride along on cross-site WebSocket handshakes;
// a Bearer one can't come from a page (browsers can't set the header on a WebSocket).
import { Hono } from 'hono'
import type { AppEnv } from './auth/session'
import { projectOf } from './lib/project-scope'

/** x-tail-session for a CLI token: the object rechecks these against cli_tokens rather than sessions. */
export const TOKEN_SESSION_PREFIX = 'tok:'

export const tail = new Hono<AppEnv>()

/** A handshake from a page on another origin. No Origin = not a browser (still needs the cookie). */
export const foreignOrigin = (origin: string | undefined, requestUrl: string) => !!origin && origin !== new URL(requestUrl).origin

tail.get('/', async (c) => {
  const auth = c.get('auth')
  if (auth.via === 'session' && foreignOrigin(c.req.header('origin'), c.req.url)) return c.json({ error: 'forbidden' }, 403)
  // a tool can't hold a stream, and there is no session for the object to check again
  if (auth.via === 'mcp') return c.json({ error: 'forbidden' }, 403)
  const p = await projectOf(c)
  if (p instanceof Response) return p
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'upgrade_required' }, 426)
  // the object checks the session (or token) again on its alarm, so a sign-out, a revoke or a disabled user ends the tail
  const headers = new Headers(c.req.raw.headers)
  headers.delete('authorization')
  headers.set('x-tail-project', p.id)
  headers.set('x-tail-session', auth.via === 'token' ? TOKEN_SESSION_PREFIX + auth.hash : auth.hash)
  return c.env.TAIL.getByName(p.id).fetch(new Request(c.req.raw, { headers }))
})
