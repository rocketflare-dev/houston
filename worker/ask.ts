// POST /api/query/ask (session, ?project=): a question in plain words → a proposed query AST, built by a model through
// the build_query tool and validated by querySchema. The query isn't run here; the page shows it as chips first.
import type { Context } from 'hono'
import type { AppEnv } from './auth'
import { querySchema, timeRangeSchema, type QueryInput, type TimeRange } from '../shared/query/ast'
import { basinRunner } from './lib/basin'
import type { Ctx } from './lib/query/compile'
import { isDevMode } from './lib/auth-utils'
import { modelRunner, ModelError } from './lib/model'
import { ask } from './lib/ask/ask'
import { askContext } from './lib/ask/context'
import { ASK_SIGNALS, validZone, type AskSignal } from './lib/ask/prompt'
import { askRate, finishCall, startCall } from './lib/ask/calls'

/** The default model (docs/ask-bench.md); AI_MODEL overrides it. */
export const DEFAULT_MODEL = '@cf/mistralai/mistral-small-3.1-24b-instruct'
const MAX_QUESTION = 500

type Vars = AppEnv & { Variables: AppEnv['Variables'] & { projectId: string } }
type Body = { question?: unknown; signal?: unknown; timeRange?: unknown; current?: unknown; timeZone?: unknown; model?: unknown }

export async function askRoute(c: Context<Vars>, ctx: Ctx) {
  const body = await c.req.json<Body>().catch(() => ({}) as Body)
  const question = typeof body.question === 'string' ? body.question.trim() : ''
  if (!question || question.length > MAX_QUESTION) return c.json({ error: 'invalid_question' }, 400)
  const signal = body.signal === undefined ? undefined : ASK_SIGNALS.includes(body.signal as AskSignal) ? (body.signal as AskSignal) : null
  if (signal === null) return c.json({ error: 'invalid_signal' }, 400)
  let timeRange: TimeRange | undefined
  if (body.timeRange !== undefined) {
    const t = timeRangeSchema.safeParse(body.timeRange)
    if (!t.success) return c.json({ error: 'invalid_time_range' }, 400)
    timeRange = t.data
  }
  let current: QueryInput | undefined
  if (body.current !== undefined && body.current !== null) {
    const q = querySchema.safeParse(body.current)
    if (!q.success) return c.json({ error: 'invalid_query' }, 400)
    current = q.data
  }
  const timeZone = validZone(typeof body.timeZone === 'string' ? body.timeZone : 'UTC')
  // the benchmark (scripts/ask-bench.ts) picks the model, in dev only
  const model = isDevMode(c.env.APP_URL) && typeof body.model === 'string' && body.model ? body.model : c.env.AI_MODEL || DEFAULT_MODEL

  const user = c.get('user')
  const call = await startCall(c.env.DB, { userId: user.id, projectId: ctx.projectId, model, limit: askRate(c.env.ASK_RATE_PER_MIN) }, ctx.now)
  if ('retryAfter' in call) {
    c.header('Retry-After', String(call.retryAfter))
    return c.json({ error: 'rate_limited', retryAfter: call.retryAfter, message: `Try again in ${call.retryAfter} s.` }, 429)
  }
  const waitUntil = (p: Promise<unknown>) => c.executionCtx.waitUntil(p)
  const t0 = Date.now()
  try {
    const hints = await askContext({ db: c.env.DB, basin: basinRunner(c.env, waitUntil), ctx, waitUntil }, signal ? [signal] : ASK_SIGNALS)
    const r = await ask(modelRunner(c.env), model, { question, signal, current, timeRange, now: ctx.now, timeZone, ...hints })
    waitUntil(finishCall(c.env.DB, call.id, { outcome: r.outcome, ms: r.ms, error: r.ok ? null : (r.outcome === 'refused' ? r.reason : r.issues.join('; ')).slice(0, 500) }).catch((e) => console.error('ask_calls', e)))
    if (!r.ok) return c.json({ error: 'unanswerable', message: r.reason }, 422)
    return c.json({ query: r.query, ...(r.explanation && { explanation: r.explanation }), meta: { model, ms: Date.now() - t0, modelMs: r.ms, repaired: r.outcome === 'repaired' } })
  } catch (e) {
    const ms = e instanceof ModelError ? e.ms : Date.now() - t0
    waitUntil(finishCall(c.env.DB, call.id, { outcome: 'error', ms, error: String((e as Error)?.message ?? e).slice(0, 500) }).catch(() => {}))
    if (e instanceof ModelError) {
      console.error('ask model', e.kind, e.message)
      return c.json({ error: e.kind === 'unsupported_model' ? 'model_unsupported' : 'model_unavailable' }, 503)
    }
    throw e
  }
}
