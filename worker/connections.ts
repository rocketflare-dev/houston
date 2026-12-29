// The user's side of the MCP server: the consent page's calls, their connected apps, and the admins' switch.
import { Hono, type Context } from 'hono'
import type { ConnectionsResponse, ConsentRequest, McpSettings } from '../shared/mcp'
import type { AppEnv } from './auth'
import { consentRequest, decide } from './lib/mcp/oauth'
import { issuerOf, listConnections, mcpEnabled, resourceUrl, revokeGrant, setMcpEnabled } from './lib/mcp/store'

const settings = async (c: Context<AppEnv>): Promise<McpSettings> => ({ enabled: await mcpEnabled(c.env.DB), url: resourceUrl(c.env, c.req.url) })

/** /api/oauth/consent: a browser session only, so a token can't approve another sign-in. */
export const consent = new Hono<AppEnv>()

consent.use('*', async (c, next) => {
  // stricter than the app-wide check: on a write the Origin must be present and ours
  if (c.req.method !== 'GET' && c.req.header('origin') !== new URL(c.req.url).origin) return c.json({ error: 'forbidden' }, 403)
  if (c.get('auth').via !== 'session') return c.json({ error: 'unauthorized' }, 401)
  if (!(await mcpEnabled(c.env.DB))) return c.json({ error: 'mcp_disabled', message: 'The MCP server is turned off.' }, 403)
  c.header('Cache-Control', 'no-store')
  await next()
})

// 404 covers unknown, expired and already decided
consent.get('/:id', async (c) => {
  const request = await consentRequest(c.env.DB, c.req.param('id'))
  return request ? c.json({ request } satisfies { request: ConsentRequest }) : c.json({ error: 'not_found' }, 404)
})

consent.post('/', async (c) => {
  const body = await c.req.json<{ requestId?: unknown; approve?: unknown }>().catch(() => ({}) as { requestId?: unknown; approve?: unknown })
  if (typeof body?.approve !== 'boolean') return c.json({ error: 'invalid' }, 400)
  const server = { issuer: issuerOf(c.env, c.req.url), resource: resourceUrl(c.env, c.req.url) }
  const redirectTo = await decide(c.env.DB, server, body.requestId, c.get('user').id, body.approve)
  return redirectTo ? c.json({ redirectTo }) : c.json({ error: 'not_found' }, 404)
})

/** /api/connections: the apps connected as the signed-in user. */
export const connections = new Hono<AppEnv>()

connections.get('/', async (c) => c.json({ connections: await listConnections(c.env.DB, c.get('user').id), server: await settings(c) } satisfies ConnectionsResponse))

connections.delete('/:id', async (c) => ((await revokeGrant(c.env.DB, c.req.param('id'), 'user', Date.now(), c.get('user').id)) ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404)))

/** /api/admin/mcp: whether the server is on (behind requireAdmin, admin.ts). */
export const mcpAdmin = new Hono<AppEnv>()

mcpAdmin.get('/', async (c) => c.json(await settings(c)))

mcpAdmin.put('/', async (c) => {
  const body = await c.req.json<{ enabled?: unknown }>().catch(() => ({}) as { enabled?: unknown })
  if (typeof body?.enabled !== 'boolean') return c.json({ error: 'invalid' }, 400)
  await setMcpEnabled(c.env.DB, body.enabled)
  return c.json(await settings(c))
})
