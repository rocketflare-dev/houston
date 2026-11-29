// One invocation per Workers handler call: `withRequest` (fetch), `withScheduled` (cron), `withQueue` (a queue
// batch) and `withStep` / `tracedStep` (a Workflow step). Each wraps the call in `houston.run` under one span and
// flushes in the call's `waitUntil` (a step awaits its flush, so its records leave when the step ends).
import { errorMessage } from './attributes.ts'
import type { Houston, Span } from './houston.ts'
import { failServerSpan, finishServerSpan, startServerSpan } from './http.ts'
import type { Attributes } from './otlp.ts'

/** A Houston, or a function of the handler's env that returns one (memoise it per env). */
export type HoustonSource<E> = Houston | ((env: E) => Houston)

/** What the wrappers use of an `ExecutionContext`. */
export interface WaitUntilContext {
  waitUntil(promise: Promise<unknown>): void
}

const resolve = <E>(source: HoustonSource<E>, env: E): Houston => (typeof source === 'function' ? source(env) : source)

const waitUntilOf = (ctx: WaitUntilContext | undefined) =>
  ctx && typeof ctx.waitUntil === 'function' ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined

async function spanned<T>(houston: Houston, span: Span, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await houston.withSpan(span, fn)
  } catch (error) {
    span.recordException(error)
    span.setStatus('error', errorMessage(error))
    throw error
  } finally {
    span.end()
  }
}

export interface WithRequestOptions {
  /** The route pattern for `http.route` and the span name (e.g. from your router). Default none. */
  route?: (request: Request) => string | undefined
  /** Skip a request entirely (no span, no flush), e.g. a health probe. */
  ignore?: (request: Request) => boolean
}

/**
 * A `fetch` handler as one invocation under a SERVER span (method, `url.*`, status; a 5xx or a throw is ERROR),
 * continuing an incoming `traceparent`. For Hono apps use `houstonMiddleware` from `./hono` instead.
 */
export function withRequest<E, C extends WaitUntilContext, R extends Request>(
  houston: HoustonSource<E>,
  handler: (request: R, env: E, ctx: C) => Response | Promise<Response>,
  options: WithRequestOptions = {},
): (request: R, env: E, ctx: C) => Promise<Response> {
  return async (request, env, ctx) => {
    const h = resolve(houston, env)
    if (!h.enabled || options.ignore?.(request)) return handler(request, env, ctx)
    return h.run(
      async () => {
        const span = startServerSpan(h, request)
        try {
          const response = await h.withSpan(span, () => handler(request, env, ctx))
          try {
            finishServerSpan(span, request.method, options.route?.(request), response.status)
          } catch {
            // telemetry never changes the response
          }
          return response
        } catch (error) {
          failServerSpan(span, error)
          throw error
        } finally {
          span.end()
        }
      },
      { waitUntil: waitUntilOf(ctx) },
    )
  }
}

/** What `withScheduled` reads of a `ScheduledController`. */
export interface ScheduledLike {
  cron: string
  scheduledTime: number
}

/** A `scheduled` handler as one invocation under a `cron <expression>` span (`faas.trigger` timer). */
export function withScheduled<E, C extends WaitUntilContext, S extends ScheduledLike>(
  houston: HoustonSource<E>,
  handler: (controller: S, env: E, ctx: C) => unknown,
): (controller: S, env: E, ctx: C) => Promise<void> {
  return async (controller, env, ctx) => {
    const h = resolve(houston, env)
    if (!h.enabled) return void (await handler(controller, env, ctx))
    await h.run(
      () => {
        const span = h.startSpan(`cron ${controller.cron}`, {
          attributes: { 'faas.trigger': 'timer', 'faas.cron': controller.cron, 'faas.time': new Date(controller.scheduledTime).toISOString() },
        })
        return spanned(h, span, async () => void (await handler(controller, env, ctx)))
      },
      { waitUntil: waitUntilOf(ctx) },
    )
  }
}

/** What `withQueue` reads of a `MessageBatch`. */
export interface MessageBatchLike {
  queue: string
  messages: readonly unknown[]
}

/** A `queue` handler as one invocation under a CONSUMER `process <queue>` span with the batch size. */
export function withQueue<E, C extends WaitUntilContext, B extends MessageBatchLike>(
  houston: HoustonSource<E>,
  handler: (batch: B, env: E, ctx: C) => unknown,
): (batch: B, env: E, ctx: C) => Promise<void> {
  return async (batch, env, ctx) => {
    const h = resolve(houston, env)
    if (!h.enabled) return void (await handler(batch, env, ctx))
    await h.run(
      () => {
        const span = h.startSpan(`process ${batch.queue}`, {
          kind: 'consumer',
          attributes: {
            'messaging.system': 'cloudflare.queues',
            'messaging.operation.type': 'process',
            'messaging.destination.name': batch.queue,
            'messaging.batch.message_count': batch.messages.length,
          },
        })
        return spanned(h, span, async () => void (await handler(batch, env, ctx)))
      },
      { waitUntil: waitUntilOf(ctx) },
    )
  }
}

export interface WithStepOptions {
  /** The parent's `traceparent` (from the workflow payload, set with `houston.traceparent()`), so the step joins its trace. */
  traceparent?: string | null
  /** Extra span attributes. */
  attributes?: Attributes
  /** Hand the flush to this instead of awaiting it at the step's end. */
  waitUntil?: (promise: Promise<unknown>) => void
}

/**
 * One Workflow step as its own invocation: a `step <name>` span (a child of `traceparent` when given) whose
 * records are flushed when the step ends. Use it inside `step.do(name, () => withStep(houston, name, fn, …))`,
 * or wrap the whole `step` with `tracedStep`.
 */
export function withStep<T>(houston: Houston, name: string, fn: (span: Span) => Promise<T> | T, options: WithStepOptions = {}): Promise<T> {
  if (!houston.enabled) return Promise.resolve().then(() => fn(houston.startSpan(name)))
  return houston.run(
    () => {
      const span = houston.startSpan(`step ${name}`, {
        parent: options.traceparent ?? undefined,
        attributes: { 'workflow.step.name': name, ...options.attributes },
      })
      return spanned(houston, span, () => fn(span))
    },
    { waitUntil: options.waitUntil },
  )
}

/** The part of a `WorkflowStep` that `tracedStep` wraps. */
export interface WorkflowStepLike {
  do: (name: string, ...rest: never[]) => Promise<unknown>
}

/**
 * `step` with every `step.do(name, [config], fn)` callback run through `withStep`, so each step is its own
 * invocation in the workflow's trace. Everything else (`sleep`, `waitForEvent`, …) is the step's own.
 */
export function tracedStep<S extends WorkflowStepLike>(houston: Houston, step: S, options: Omit<WithStepOptions, 'attributes'> = {}): S {
  if (!houston.enabled) return step
  const call = (name: string, ...rest: unknown[]) => (step as unknown as { do: (...a: unknown[]) => Promise<unknown> }).do(name, ...rest)
  const traced = (name: string, ...rest: unknown[]) => {
    const at = rest.length - 1
    const fn = rest[at]
    if (typeof fn !== 'function') return call(name, ...rest)
    const args = [...rest]
    args[at] = () => withStep(houston, name, () => (fn as () => unknown)(), options)
    return call(name, ...args)
  }
  // Methods are called on the real step as `step[key](...)`, never through `.call`/`.bind`: the runtime's
  // WorkflowStep is an RPC stub, which treats `do.call` as a remote method named `call`. It may also keep private
  // state a proxy receiver can't reach.
  return new Proxy(step, {
    get(target, key) {
      if (key === 'do') return traced
      const value = Reflect.get(target, key)
      return typeof value === 'function'
        ? (...args: unknown[]) => (target as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[key](...args)
        : value
    },
  })
}
