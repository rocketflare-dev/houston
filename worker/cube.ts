// The semantic layer API (session or CLI token): drizzle-cube's REST surface over the Logs, Spans and Metrics cubes,
// each route forwarded to the per-request cube app (worker/lib/cube/). Scope is the optional X-Houston-Project header
// (id or slug: that project only); without it every project. X-Houston-Range (`last=` or `from=&to=`) is the window
// for queries that state none. Bounds on every query: worker/lib/cube/scope.ts.
import { Hono, type Context } from 'hono'
import type { AppEnv } from './auth'
import { BasinError, ERROR_STATUS } from './lib/basin'
import { CompileError } from './lib/query/compile'
import { cubeApp, cubeContext, PROJECT_HEADER, RANGE_HEADER, requestQueries, windowSearch } from './lib/cube/app'
import { WindowError } from './lib/cube/window'

export const cube = new Hono<AppEnv>()

cube.onError((e, c) => {
  if (e instanceof BasinError) return c.json({ error: e.kind, message: e.message }, ERROR_STATUS[e.kind])
  if (e instanceof WindowError) return c.json({ error: e.code, message: e.message }, 400)
  if (e instanceof CompileError) return c.json({ error: 'invalid_query', message: e.message }, 400)
  console.error('cube', e)
  return c.json({ error: 'internal' }, 500)
})

async function forward(c: Context<AppEnv>) {
  const url = new URL(c.req.url)
  const body = c.req.method === 'POST' ? await c.req.text() : undefined
  const ctx = await cubeContext(c.env.DB, {
    project: c.req.header(PROJECT_HEADER) || undefined,
    search: windowSearch(url.searchParams, c.req.header(RANGE_HEADER)),
    queries: requestQueries(url.pathname, url.searchParams, body),
    userId: c.get('user').id,
  })
  if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status)
  const { app, failure } = cubeApp(c.env, ctx, (p) => c.executionCtx.waitUntil(p))
  // the body was read above, so the cube app gets a fresh request with it
  const res = await app.fetch(new Request(url, { method: c.req.method, headers: c.req.raw.headers, body }), c.env, c.executionCtx)
  const f = failure()
  if (f && !res.ok) throw f
  return res
}

// registered one by one (never .all(): the CLI parity check reads that as middleware); the paths CubeClient calls
cube.get('/meta', forward)
cube.get('/load', forward)
cube.post('/load', forward)
cube.post('/batch', forward)
cube.get('/sql', forward)
cube.post('/dry-run', forward)
cube.post('/explain', forward)
