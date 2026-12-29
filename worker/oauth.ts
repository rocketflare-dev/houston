// The MCP server's public sign-in routes, outside /api: OAuth for clients that identify themselves by a metadata
// document (rules in lib/mcp/oauth.ts). The user's side, consent and connections, is in connections.ts.
//   GET  /oauth/authorize  → /consent?request=<id> in the app, back to the client with an error, or a page of ours
//   POST /oauth/token      code or refresh token → a token pair (form-encoded, public clients, PKCE)
//   POST /oauth/revoke     RFC 7009, 200 whatever the token was
//   GET  /.well-known/…    what a client discovers all this from
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { MCP_SCOPES } from '../shared/mcp'
import { readCapped } from './lib/mcp/clients'
import { exchangeCode, OAuthError, paramsOf, refreshTokens, revokeToken, startAuthorization } from './lib/mcp/oauth'
import { issuerOf, mcpEnabled, resourceUrl } from './lib/mcp/store'
import { allowed, authLimit, clientIp, RETRY_AFTER_S } from './lib/rate-limit'

type OAuthEnv = { Bindings: Env }
type C = Context<OAuthEnv>

export const oauth = new Hono<OAuthEnv>()

const serverOf = (c: C) => ({ issuer: issuerOf(c.env, c.req.url), resource: resourceUrl(c.env, c.req.url) })

/** Any origin, never credentials: these routes read no cookie. */
const open = cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Content-Type', 'Authorization', 'MCP-Protocol-Version'], maxAge: 600 })
for (const path of ['/oauth/token', '/oauth/revoke']) oauth.use(path, open)

const escape = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

/** For when there is nowhere safe to redirect to. System colours: it can't read the app's theme. */
function page(c: C, status: 400 | 429 | 503, description: string) {
  c.header('Cache-Control', 'no-store')
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Can’t connect to houston</title><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"></head>
<body style="font:15px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><main><h1 style="font-size:1.25rem">Can’t connect to houston</h1><p>${escape(description)}</p><p>Close this tab, then try again from the app you were connecting.</p></main></body></html>`,
    status,
  )
}

oauth.get('/oauth/authorize', async (c) => {
  if (await authLimit(c.env, c.req.raw)) {
    c.header('Retry-After', String(RETRY_AFTER_S))
    return page(c, 429, 'Too many sign-in attempts from this address. Try again in a minute.')
  }
  if (!(await mcpEnabled(c.env.DB))) return page(c, 503, 'The MCP server is turned off. An admin can turn it on in Settings.')
  const r = await startAuthorization(c.env.DB, serverOf(c), paramsOf(new URL(c.req.url).searchParams))
  if (r.kind === 'page') {
    if (r.reason) console.log(`oauth: refused the client document at ${JSON.stringify(c.req.query('client_id')?.slice(0, 200))}: ${r.reason}`)
    return page(c, r.status, r.description)
  }
  c.header('Cache-Control', 'no-store')
  // signed out, the app sends them to /login and back
  return c.redirect(r.kind === 'redirect' ? r.location : `/consent?request=${r.id}`, 302)
})

const MAX_FORM = 16 * 1024

const fail = (c: C, status: 400 | 429 | 503, error: string, error_description: string) => {
  if (status !== 400) c.header('Retry-After', String(RETRY_AFTER_S))
  return c.json({ error, error_description }, status)
}

/** MCP_LIMIT per IP, then the form; a Response is the refusal. */
async function formOf(c: C): Promise<Record<string, string | undefined> | Response> {
  c.header('Cache-Control', 'no-store')
  if (!(await allowed(c.env.MCP_LIMIT, 'MCP_LIMIT', `ip:${clientIp(c.req.raw)}`))) return fail(c, 429, 'temporarily_unavailable', 'Too many requests, retry later')
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(c.req.header('content-type') ?? '')) return fail(c, 400, 'invalid_request', 'The body must be application/x-www-form-urlencoded')
  const text = await readCapped(c.req.raw.body, MAX_FORM)
  return text === null ? fail(c, 400, 'invalid_request', 'The body is too large') : paramsOf(new URLSearchParams(text))
}

oauth.post('/oauth/token', async (c) => {
  const form = await formOf(c)
  if (form instanceof Response) return form
  // not an invalid_grant, which would make clients drop their sign-in
  if (!(await mcpEnabled(c.env.DB))) return fail(c, 503, 'temporarily_unavailable', 'The MCP server is turned off')
  try {
    const run = form.grant_type === 'authorization_code' ? exchangeCode : form.grant_type === 'refresh_token' ? refreshTokens : null
    if (!run) return fail(c, 400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')
    const t = await run(c.env.DB, serverOf(c), form)
    return c.json({ access_token: t.accessToken, token_type: 'Bearer', expires_in: t.expiresIn, refresh_token: t.refreshToken, scope: t.scopes.join(' ') })
  } catch (e) {
    if (e instanceof OAuthError) return fail(c, 400, e.code, e.message)
    throw e
  }
})

// works while the server is off too
oauth.post('/oauth/revoke', async (c) => {
  const form = await formOf(c)
  if (form instanceof Response) return form
  await revokeToken(c.env.DB, form)
  return c.body(null, 200)
})

/** RFC 9728 */
for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
  oauth.use(path, open)
  oauth.get(path, (c) => {
    const s = serverOf(c)
    return c.json({ resource: s.resource, authorization_servers: [s.issuer], scopes_supported: MCP_SCOPES, bearer_methods_supported: ['header'], resource_name: 'houston' })
  })
}

/** RFC 8414 (some clients ask for the OpenID name first). No registration_endpoint: a client is its metadata document. */
for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
  oauth.use(path, open)
  oauth.get(path, (c) => {
    const { issuer } = serverOf(c)
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: MCP_SCOPES,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    })
  })
}

oauth.notFound((c) => c.json({ error: 'not_found' }, 404))
oauth.onError((e, c) => {
  console.error('oauth', e)
  return c.json({ error: 'server_error' }, 500)
})

/** The paths outside /api and /v1 that this app answers (/mcp itself isn't built yet: 404). */
export const isOAuthPath = (path: string) => path === '/mcp' || path.startsWith('/oauth/') || path.startsWith('/.well-known/')
