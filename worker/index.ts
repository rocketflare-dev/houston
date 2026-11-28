import { Hono } from 'hono'
import { auth, requireUser, type AppEnv } from './auth'
import { admin } from './admin'
import { projectRefs } from './projects'
import { crossOriginWrite } from './lib/auth-utils'
import { ingest } from './ingest'
import { query } from './query'
import { tail } from './tail'

export { Tail } from './tail-do'

export const app = new Hono<AppEnv>().basePath('/api')

// CSRF backstop for every cookie-authenticated write
app.use('*', async (c, next) => {
  if (crossOriginWrite(c.req.method, c.req.header('origin'), c.req.url)) return c.json({ error: 'forbidden' }, 403)
  await next()
})

// --- public ---
app.route('/auth', auth)

// --- everything below requires a user ---
app.use('*', requireUser)
app.route('/projects', projectRefs) // id, name, slug only
app.route('/admin', admin) // 404 unless users.is_admin
app.route('/tail', tail) // WebSocket upgrade, proxied to the project's Tail object
app.route('/', query) // ?project= on every route: /query, /query/histogram, /traces/:id, /facets/:field, /services, /saved-queries

app.notFound((c) => c.json({ error: 'not_found' }, 404))

export default {
  // OTLP ingest (/v1/*) is its own app: key auth, no session, no CSRF check
  fetch: (req, env, ctx) => (new URL(req.url).pathname.startsWith('/v1/') ? ingest.fetch(req, env, ctx) : app.fetch(req, env, ctx)),
  // every minute (wrangler.jsonc): monitors come in a later step
  async scheduled() {},
} satisfies ExportedHandler<Env>
