// POST /mcp: the MCP server, stateless Streamable HTTP with buffered answers. A tool is a CLI command's twin and calls
// the same API routes in process (lib/mcp/). In order: CORS, Origin, method, body size, the switch, who is calling, one
// message at a time; then the SDK, loaded on the first request that gets that far.
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { MCP_SCOPES } from '../shared/mcp'
import { bearer } from './auth/session'
import { userForToken } from './lib/cli-tokens'
import { apiAs, type AppFetch } from './lib/mcp/api'
import { readCapped } from './lib/mcp/clients'
import type { Caller } from './lib/mcp/server'
import { accessFor, issuerOf, mcpEnabled, resourceMetadataUrl, resourceUrl, touchAccess } from './lib/mcp/store'
import { allowed } from './lib/rate-limit'

type McpEnv = { Bindings: Env }
type C = Context<McpEnv>

/** A dashboard's config may be 512 KB, and is escaped once more on the way here. */
export const MAX_BODY = 2 * 1024 * 1024

const open = cors({
  origin: '*',
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: ['Authorization', 'Content-Type', 'Accept', 'Mcp-Protocol-Version', 'Mcp-Method', 'Mcp-Name', 'Mcp-Session-Id', 'Last-Event-ID'],
  exposeHeaders: ['WWW-Authenticate', 'Mcp-Protocol-Version'],
  maxAge: 600,
})

/** An app's access token, or a CLI token (which may do all its user may). Never a cookie. */
async function callerOf(c: C, raw: string | null): Promise<Caller | null> {
  if (!raw) return null
  const access = await accessFor(c.env.DB, raw, resourceUrl(c.env, c.req.url))
  if (access) {
    c.executionCtx.waitUntil(touchAccess(c.env.DB, access).catch((e) => console.error('mcp touch', e)))
    return { user: access.user, scopes: access.scopes, key: `grant:${access.grantId}` }
  }
  const token = await userForToken(c.env.DB, raw)
  return token && { user: token.user, scopes: [...MCP_SCOPES], key: `token:${token.tokenId}` }
}

const rpcError = (status: number, code: number, message: string) => Response.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status })

const isBatch = (text: string) => {
  try {
    return Array.isArray(JSON.parse(text))
  } catch {
    return false // the SDK answers a parse error
  }
}

export function mcpServer(app: AppFetch) {
  const mcp = new Hono<McpEnv>()
  mcp.use('*', open)

  mcp.all('/mcp', async (c) => {
    c.header('Cache-Control', 'no-store')
    // no Origin is every client that isn't a web page; a page of another site may not use this (DNS rebinding too)
    const origin = c.req.header('origin')
    if (origin && origin !== issuerOf(c.env, c.req.url)) return c.json({ error: 'forbidden', message: 'This Origin may not call the MCP server.' }, 403)
    // a listen subscription is a stream that never ends, and the tool list is never pushed
    if (c.req.method !== 'POST' || c.req.header('mcp-method')?.trim() === 'subscriptions/listen') {
      c.header('Allow', 'POST')
      return c.json({ error: 'method_not_allowed' }, 405)
    }
    const body = await readCapped(c.req.raw.body, MAX_BODY)
    if (body === null) return c.json({ error: 'too_large' }, 413)

    // before the caller: while it is off, signing in would lead nowhere
    if (!(await mcpEnabled(c.env.DB))) return c.json({ error: 'mcp_disabled', message: 'The MCP server is turned off. An admin can turn it on in Settings.' }, 403)
    const raw = bearer(c)
    const caller = await callerOf(c, raw)
    const metadata = resourceMetadataUrl(c.env, c.req.url)
    if (!caller) {
      c.header('WWW-Authenticate', `Bearer resource_metadata="${metadata}"${raw === null ? '' : ', error="invalid_token", error_description="The token is unknown, expired or revoked"'}`)
      return c.json({ error: 'unauthorized' }, 401)
    }
    if (isBatch(body)) return rpcError(400, -32600, 'JSON-RPC batches are not supported')

    const [{ createMcpHandler, McpServer }, { buildServer }, { TOOLS }] = await Promise.all([import('@modelcontextprotocol/server'), import('./lib/mcp/server'), import('./lib/mcp/tools')])
    const options = {
      caller,
      api: apiAs(app, c.env, c.executionCtx as ExecutionContext, issuerOf(c.env, c.req.url), caller.user),
      tools: TOOLS,
      limited: async () => !(await allowed(c.env.MCP_LIMIT, 'MCP_LIMIT', caller.key)),
    }
    const handler = createMcpHandler(() => buildServer(McpServer, options), { maxRequestBodySize: MAX_BODY, keepAliveMs: 0 })
    const res = await handler.fetch(new Request(c.req.url, { method: 'POST', headers: c.req.raw.headers, body }), {
      authInfo: { token: '', clientId: caller.key, scopes: caller.scopes, resourceMetadataUrl: metadata },
    })
    // the 2025 protocol's answers are event streams, written as the tool runs: read to the end while the request is open
    const answer = await res.arrayBuffer()
    return c.newResponse(answer.byteLength ? answer : null, res)
  })

  mcp.notFound((c) => c.json({ error: 'not_found' }, 404))
  mcp.onError((e, c) => {
    console.error('mcp', e)
    return c.json({ error: 'internal' }, 500)
  })
  return mcp
}
