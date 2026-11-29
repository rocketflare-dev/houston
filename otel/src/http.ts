// The SERVER span of an HTTP request, shared by the Hono middleware and `withRequest`: the request attributes
// houston promotes (`http.request.method`, later `http.route` and `http.response.status_code`) plus `url.*`.
import { errorMessage } from './attributes.ts'
import type { Houston, Span } from './houston.ts'
import type { Attributes } from './otlp.ts'

export function requestAttributes(request: Request): Attributes {
  const url = new URL(request.url)
  return {
    'http.request.method': request.method,
    'url.path': url.pathname,
    'url.scheme': url.protocol.replace(/:$/, ''),
    'server.address': url.hostname,
    'user_agent.original': request.headers.get('user-agent') ?? undefined,
  }
}

export function startServerSpan(houston: Houston, request: Request): Span {
  return houston.startSpan(request.method, {
    kind: 'server',
    parent: request.headers.get('traceparent') ?? undefined,
    attributes: requestAttributes(request),
  })
}

/** Name, route and status once the response exists; a 5xx is ERROR, `error` (if any) an `exception` event. */
export function finishServerSpan(span: Span, method: string, route: string | undefined, status: number, error?: unknown): void {
  span.updateName(route ? `${method} ${route}` : method)
  span.setAttributes({ 'http.route': route, 'http.response.status_code': status })
  if (error !== undefined) span.recordException(error)
  if (status >= 500) span.setStatus('error', error !== undefined ? errorMessage(error) : `HTTP ${status}`)
}

/** A handler threw: the runtime answers 500. */
export function failServerSpan(span: Span, error: unknown): void {
  span.recordException(error)
  span.setStatus('error', errorMessage(error))
  span.setAttribute('http.response.status_code', 500)
}
