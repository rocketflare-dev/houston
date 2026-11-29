// The semantic layer API (session or CLI token): drizzle-cube's REST surface over the Logs, Spans and Metrics cubes,
// each route forwarded to the per-request cube app (worker/lib/cube/). Scope is the optional X-Houston-Project header
// (id or slug: that project only); without it every project. X-Houston-Range (`last=` or `from=&to=`) is the window
// for queries that state none. Bounds on every query: worker/lib/cube/scope.ts. POST /agent/chat is the notebook agent
// (SSE): a question answered on Workers AI with the same cubes, window and bounds (worker/lib/cube/agent.ts).
import { Hono, type Context } from 'hono'
import type { AppEnv } from './auth'
import { BasinError, ERROR_STATUS } from './lib/basin'
import { CompileError } from './lib/query/compile'
import { cubeApp, cubeContext, MODEL_HEADER, PROJECT_HEADER, RANGE_HEADER, requestQueries, windowSearch, withWindowRanges } from './lib/cube/app'
import { WindowError } from './lib/cube/window'
import { DEFAULT_NOTEBOOK_MODEL, MAX_NOTEBOOK_MESSAGE, notebookAgent, windowNote } from './lib/cube/agent'
import { WorkersAiProvider } from './lib/cube/workers-ai-provider'
import { askRate, finishCall, startCall } from './lib/ask/calls'
import { isDevMode } from './lib/auth-utils'
import { modelRunner } from './lib/model'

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
  // a request on the top bar's range (X-Houston-Range: dashboards, notebooks) gets its time series gap-filled
  const sent = c.req.header(RANGE_HEADER) ? withWindowRanges(url.pathname, url.searchParams, body, ctx.window) : { search: url.searchParams, body }
  url.search = sent.search.toString()
  // the body was read above, so the cube app gets a fresh request with it
  const headers = new Headers(c.req.raw.headers)
  headers.delete('content-length') // the body may have grown
  const res = await app.fetch(new Request(url, { method: c.req.method, headers, body: sent.body }), c.env, c.executionCtx)
  const f = failure()
  if (f && !res.ok) throw f
  return res
}

/**
 * The notebook agent: { message, history?, sessionId? } → drizzle-cube's SSE stream. Rate-limited with Ask's limit
 * (ask_calls, kind notebook); the call row is finished when the stream ends, with the model time and turns.
 */
async function agentChat(c: Context<AppEnv>) {
  const url = new URL(c.req.url)
  const body = await c.req.text()
  let parsed: { message?: unknown } = {}
  try {
    parsed = JSON.parse(body)
  } catch {
    // an empty or broken body is an invalid message below
  }
  const message = typeof parsed?.message === 'string' ? parsed.message.trim() : ''
  if (!message || message.length > MAX_NOTEBOOK_MESSAGE) return c.json({ error: 'invalid_message', message: `Ask a question of at most ${MAX_NOTEBOOK_MESSAGE} characters.` }, 400)
  const user = c.get('user')
  const ctx = await cubeContext(c.env.DB, {
    project: c.req.header(PROJECT_HEADER) || undefined,
    search: windowSearch(url.searchParams, c.req.header(RANGE_HEADER)),
    queries: [],
    userId: user.id,
  })
  if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status)
  // the benchmark (scripts/notebook-bench.ts) picks the model, in dev only
  const model = (isDevMode(c.env.APP_URL) && c.req.header(MODEL_HEADER)) || c.env.NOTEBOOK_MODEL || DEFAULT_NOTEBOOK_MODEL
  const call = await startCall(c.env.DB, { userId: user.id, projectId: ctx.scope === 'project' ? ctx.projectIds[0] : null, model, limit: askRate(c.env.ASK_RATE_PER_MIN), kind: 'notebook' }, ctx.now)
  if ('retryAfter' in call) {
    c.header('Retry-After', String(call.retryAfter))
    return c.json({ error: 'rate_limited', retryAfter: call.retryAfter, message: `Try again in ${call.retryAfter} s.` }, 429)
  }
  const waitUntil = (p: Promise<unknown>) => c.executionCtx.waitUntil(p)
  let ms = 0
  let failed = false
  const provider = new WorkersAiProvider(modelRunner(c.env), {
    onCall: (r) => {
      ms += r.ms
      failed ||= !r.ok
    },
    noteFor: windowNote(ctx),
  })
  const agent = notebookAgent({
    provider,
    model,
    ctx,
    onEnd: (r) => waitUntil(finishCall(c.env.DB, call.id, { outcome: r.error || failed ? 'error' : 'ok', ms, turns: r.turns, error: r.error?.slice(0, 500) ?? null }).catch((e) => console.error('ask_calls', e))),
  })
  const { app } = cubeApp(c.env, ctx, waitUntil, agent)
  // Basin errors inside the agent's tools go back to the model as tool errors; the stream itself is a 200
  return app.fetch(new Request(url, { method: 'POST', headers: c.req.raw.headers, body }), c.env, c.executionCtx)
}

// registered one by one (never .all(): the CLI parity check reads that as middleware); the paths CubeClient calls
cube.get('/meta', forward)
cube.get('/load', forward)
cube.post('/load', forward)
cube.post('/batch', forward)
cube.get('/sql', forward)
cube.post('/dry-run', forward)
cube.post('/explain', forward)
cube.post('/agent/chat', agentChat)
