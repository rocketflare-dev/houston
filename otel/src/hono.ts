// `houstonMiddleware(houston)`: one SERVER span per Hono request (method, route, status, `url.*`, user agent), the
// request as one invocation flushed in `executionCtx.waitUntil`. An incoming `traceparent` is continued.
import type { Context, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import { errorMessage } from './attributes.ts'
import type { Houston, Span } from './houston.ts'
import { failServerSpan, finishServerSpan, startServerSpan } from './http.ts'
import type { Attributes } from './otlp.ts'

export interface HoustonMiddlewareOptions {
  /** Log a 5xx's error at ERROR here too (default true). Turn it off when your `onError` already logs it. */
  logErrors?: boolean
  /** Skip a request entirely (no span, no flush), e.g. a health probe. */
  ignore?: (c: Context) => boolean
  /** Extra span attributes, read once the response exists (request id, tenant, …). */
  attributes?: (c: Context) => Attributes
}

/**
 * The route pattern the request matched, e.g. `/api/posts/:id`: the first handler (one parameter; a middleware
 * takes two) at or after the deepest dispatched index, so a request a middleware refused (a 400, a 401, a thrown
 * 500) still names its route. Undefined when no handler matched (a 404).
 */
export function routeOf(c: Context): string | undefined {
  const routes = matchedRoutes(c)
  for (let i = Math.max(0, c.req.routeIndex); i < routes.length; i++) {
    if (routes[i].handler.length < 2) return routes[i].path
  }
  return undefined
}

function waitUntilOf(c: Context): ((p: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx
    return (p) => ctx.waitUntil(p)
  } catch {
    return undefined // no execution context (a test's app.request)
  }
}

function finish(c: Context, houston: Houston, span: Span, options: HoustonMiddlewareOptions) {
  const status = c.res.status
  const route = routeOf(c)
  finishServerSpan(span, c.req.method, route, status, c.error)
  if (options.attributes) {
    try {
      span.setAttributes(options.attributes(c))
    } catch {
      // best effort
    }
  }
  if (status >= 500 && c.error && options.logErrors !== false) {
    houston.log.error(errorMessage(c.error), { 'http.request.method': c.req.method, 'http.route': route, 'http.response.status_code': status }, c.error)
  }
}

/**
 * The request-span middleware. Mount it first (before a request logger) so every log line, including what
 * `onError` logs, falls inside the span. `houston` may be a function of the context, to build it from `c.env`.
 * A 5xx (returned or thrown) sets ERROR, a thrown error is also an `exception` event. A streaming body that
 * outlives `next()` isn't covered by the span; its records go out with the next flush.
 */
export function houstonMiddleware(houston: Houston | ((c: Context) => Houston), options: HoustonMiddlewareOptions = {}): MiddlewareHandler {
  return async (c, next) => {
    const h = typeof houston === 'function' ? houston(c) : houston
    if (!h.enabled || options.ignore?.(c)) return next()
    await h.run(
      async () => {
        const span = startServerSpan(h, c.req.raw)
        let thrown = false
        try {
          await h.withSpan(span, next)
        } catch (error) {
          // only when the app's own error handling rethrows; the runtime answers 500
          thrown = true
          failServerSpan(span, error)
          if (options.logErrors !== false) h.withSpan(span, () => h.log.error(errorMessage(error), {}, error))
          throw error
        } finally {
          if (!thrown) {
            try {
              h.withSpan(span, () => finish(c, h, span, options))
            } catch {
              // telemetry never changes the response
            }
          }
          span.end()
        }
      },
      { waitUntil: waitUntilOf(c) },
    )
  }
}
