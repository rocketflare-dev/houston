// `./fetch`: one CLIENT span per outbound `fetch` under the active span, with the OTel HTTP client names: method,
// `server.address`, `server.port`, `url.scheme`, `url.full` (no userinfo, query or fragment; id-looking path segments
// redacted) and the status. Headers and bodies are never read. `traceparent` goes only to hosts in `propagateTo`.
import { errorMessage } from './attributes.ts'
import { type Houston, type Span, UNTRACED_FETCH, untracedFetch } from './houston.ts'
import type { Attributes } from './otlp.ts'

/** A host name (`api.example.com`, or `.example.com` for it and its subdomains) or a pattern tested on the host. */
export type HostMatcher = string | RegExp

export interface TracedFetchOptions {
  /** Hosts that get a `traceparent` header (your own services). Default none: third parties never see one. */
  propagateTo?: HostMatcher[]
  /** Calls to skip (no span): hosts, or a predicate of the URL and method. */
  ignore?: HostMatcher[] | ((url: URL, method: string) => boolean)
  /** A route template for the span name and `url.template` (e.g. `/v1/charges/{id}`); default the host. */
  route?: (url: URL, method: string) => string | undefined
  /** The path in `url.full`: `redactUrlPath` (default), `false` for the path as is, or your own function. */
  redactPath?: false | ((path: string) => string)
}

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' }
const METHODS = new Set(['CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'TRACE', 'QUERY'])

// a path segment that's a value rather than a name: a number, a uuid, long hex, an email, or a long token with digits
const ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[^/]*@[^/]*|(?=[^/]*\d)[A-Za-z0-9_\-.~%+=]{20,})$/i

/** `path` with each id-looking segment (number, uuid, long hex, email, long token) as `{id}`. */
export function redactUrlPath(path: string): string {
  return path
    .split('/')
    .map((segment) => (segment !== '' && ID_SEGMENT.test(segment) ? '{id}' : segment))
    .join('/')
}

const matchesHost = (host: string, matchers: readonly HostMatcher[]) =>
  matchers.some((m) => (typeof m === 'string' ? (m.startsWith('.') ? host.endsWith(m) || host === m.slice(1) : host === m) : m.test(host)))

function urlOf(input: RequestInfo | URL): URL | undefined {
  try {
    if (typeof input === 'string') return new URL(input)
    if (input instanceof URL) return input
    return new URL((input as Request).url)
  } catch {
    return undefined // a relative URL: nothing to describe
  }
}

const isRequest = (input: unknown): input is Request => typeof Request !== 'undefined' && input instanceof Request

/** The span's attributes for a request: never userinfo, query, fragment, headers or body. */
export function clientRequestAttributes(url: URL, method: string, redactPath: TracedFetchOptions['redactPath'] = redactUrlPath): Attributes {
  const port = url.port && url.port !== DEFAULT_PORTS[url.protocol] ? Number(url.port) : undefined
  let path = url.pathname
  try {
    if (redactPath !== false) path = redactPath(path)
  } catch {
    path = '/'
  }
  return {
    'http.request.method': METHODS.has(method) ? method : '_OTHER',
    'server.address': url.hostname,
    'server.port': port,
    'url.scheme': url.protocol.replace(/:$/, ''),
    'url.full': `${url.protocol}//${url.host}${path}`,
  }
}

/**
 * `fetchImpl` (default: the global `fetch`, resolved per call) with a CLIENT span per call made under an active
 * span, named `<METHOD> <host>` (or `<METHOD> <route>`). The span ends when the response headers arrive, so a
 * streamed body isn't in its duration. A status ≥ 500 or a throw (abort, timeout, network) is ERROR with
 * `error.type`. The disabled instance gets `fetchImpl` back untouched. Never changes the call's result.
 */
export function tracedFetch(houston: Houston, fetchImpl?: typeof fetch, options: TracedFetchOptions = {}): typeof fetch {
  if (!houston.enabled) return fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const inner: typeof fetch = fetchImpl ?? ((input, init) => untracedFetch(globalThis.fetch)(input, init))
  const traced = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let span: Span | undefined
    let call: [RequestInfo | URL, RequestInit | undefined] = [input, init]
    try {
      const parent = houston.activeSpan()
      const url = parent?.isRecording ? urlOf(input) : undefined
      const method = (init?.method ?? (isRequest(input) ? input.method : 'GET')).toUpperCase()
      const ignore = options.ignore
      const skip = !url || (typeof ignore === 'function' ? ignore(url, method) : ignore ? matchesHost(url.hostname, ignore) : false)
      if (url && !skip) {
        const attributes = clientRequestAttributes(url, method, options.redactPath)
        const route = options.route?.(url, method)
        if (route) attributes['url.template'] = route
        span = houston.startSpan(`${method} ${route ?? url.hostname}`, { kind: 'client', attributes })
        if (options.propagateTo && matchesHost(url.hostname, options.propagateTo)) {
          const headers = new Headers(init?.headers ?? (isRequest(input) ? input.headers : undefined))
          const value = houston.withSpan(span, () => houston.traceparent())
          if (value) headers.set('traceparent', value)
          call = [input, { ...init, headers }]
        }
      }
    } catch {
      span = undefined // tracing never changes the call
      call = [input, init]
    }
    if (!span) return inner(input, init)
    const s = span
    try {
      const response = await inner(...call)
      try {
        s.setAttribute('http.response.status_code', response.status)
        if (response.status >= 500) s.setAttribute('error.type', String(response.status)).setStatus('error', `HTTP ${response.status}`)
      } catch {
        // best effort
      }
      return response
    } catch (error) {
      const name = error instanceof Error ? error.name : undefined
      s.setAttribute('error.type', name && name !== 'Error' ? name : '_OTHER')
      s.recordException(error)
      s.setStatus('error', errorMessage(error))
      throw error
    } finally {
      s.end()
    }
  }) as typeof fetch
  Object.defineProperty(traced, UNTRACED_FETCH, { value: inner })
  return traced
}

const INSTRUMENTED: unique symbol = Symbol.for('@rocketflare/houston-otel.instrumented-fetch')

/**
 * Wrap `globalThis.fetch` with `tracedFetch` once; a second call keeps the first wrapper. Returns a function that
 * puts the original back (if nothing replaced it since). houston's own exports always bypass the wrapper. The
 * disabled instance patches nothing.
 */
export function instrumentFetch(houston: Houston, options: TracedFetchOptions = {}): () => void {
  const g = globalThis as { fetch: typeof fetch }
  const current = g.fetch as typeof fetch & { [INSTRUMENTED]?: () => void }
  if (!houston.enabled || typeof current !== 'function') return () => {}
  if (current[INSTRUMENTED]) return current[INSTRUMENTED]
  const original = current
  const traced = tracedFetch(houston, (input, init) => original(input, init), options)
  const restore = () => {
    if (g.fetch === traced) g.fetch = original
  }
  Object.defineProperty(traced, INSTRUMENTED, { value: restore })
  g.fetch = traced
  return restore
}
