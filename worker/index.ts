import { Hono } from 'hono'
import { auth, cliTokens, requireUser, signInMethods, type AppEnv } from './auth'
import { admin } from './admin'
import { projectRefs } from './projects'
import { crossOriginWrite } from './lib/auth-utils'
import { ingest } from './ingest'
import { query } from './query'
import { cube } from './cube'
import { db } from './db'
import { llm } from './llm'
import { dashboards, notebooks } from './dashboards'
import { tail } from './tail'
import { channelList, monitors } from './monitors'
import { issueAlerts, issues } from './issues'
import { overview } from './overview'
import { runIssues } from './lib/issues/run'
import { runMonitors } from './lib/monitors/run'
import { runPrices } from './lib/prices/store'
import { withSecurityHeaders } from './lib/security-headers'

export { Tail } from './tail-do'

export const app = new Hono<AppEnv>().basePath('/api')

// CSRF backstop for every cookie-authenticated write. A request with an Authorization header is authenticated by it
// alone (never the cookie; see bearer() in auth/session.ts), so it is exempt.
app.use('*', async (c, next) => {
  if (!c.req.header('authorization') && crossOriginWrite(c.req.method, c.req.header('origin'), c.req.url)) return c.json({ error: 'forbidden' }, 403)
  await next()
})

// warns (once per isolate) when no sign-in method is on
app.use('*', async (c, next) => {
  signInMethods(c.env)
  await next()
})

// --- public ---
app.route('/auth', auth)

// --- everything below requires a user ---
app.use('*', requireUser)
app.route('/projects', projectRefs) // id, name, slug only
app.route('/cli-tokens', cliTokens) // the user's own CLI sign-ins
app.route('/admin', admin) // 404 unless users.is_admin
app.route('/tail', tail) // WebSocket upgrade, proxied to the project's Tail object
app.route('/overview', overview) // every project; no ?project=
app.route('/monitors', monitors) // ?project= on every route; the list takes * (every project)
app.route('/channels', channelList) // the picker; writes are /admin/channels
app.route('/issues', issues) // as monitors
app.route('/issue-alerts', issueAlerts)
app.route('/cube', cube) // drizzle-cube's REST surface; scope from X-Houston-Project, else every project
app.route('/db', db) // ?project= on every route
app.route('/llm', llm) // likewise
app.route('/dashboards', dashboards) // shared by everyone; scope in the body, ?project= / ?scope= filter the list
app.route('/notebooks', notebooks)
app.route('/', query) // ?project= on every route: /query, /query/histogram, /traces/:id, /facets/:field, /services, /saved-queries

app.notFound((c) => c.json({ error: 'not_found' }, 404))

export default {
  // OTLP ingest (/v1/*) is its own app: key auth, no session, no CSRF check. Both get the CSP and security headers
  // (static assets get theirs from public/_headers).
  fetch: async (req, env, ctx) => withSecurityHeaders(await (new URL(req.url).pathname.startsWith('/v1/') ? ingest.fetch(req, env, ctx) : app.fetch(req, env, ctx))),
  // every minute (wrangler.jsonc): evaluates the monitors that are due, and announces and prunes issues, and once a
  // day fetches the model prices. Apart, so that none can stop another
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runMonitors(env, (p) => ctx.waitUntil(p)).catch((e) => console.error('monitors run', e)))
    ctx.waitUntil(runIssues(env))
    ctx.waitUntil(runPrices(env))
  },
} satisfies ExportedHandler<Env>
