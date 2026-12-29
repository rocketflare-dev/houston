// The houston API over fetch: `Authorization: Bearer hsc_…`, JSON in and out, and the server's `{ error, message?,
// issues? }` turned into a CliError with a hint and an exit code.
import { describeApiError } from '../../shared/api-error.ts'
import { CliError, EXIT } from './errors.ts'
import { VERSION } from './version.ts'

export type Query = Record<string, string | number | boolean | undefined | null>

const exitFor = (status: number) =>
  status === 401 ? EXIT.auth : status === 404 ? EXIT.notFound : status === 400 || status === 422 || status === 409 ? EXIT.invalid : status >= 500 || status === 429 || status === 0 ? EXIT.unavailable : EXIT.error

export class ApiError extends CliError {
  constructor(
    public status: number,
    public code: string,
    message: string,
    hint?: string,
    body?: unknown,
  ) {
    super(message, { exitCode: exitFor(status), hint, body })
  }
}

export function apiError(status: number, body: unknown, method: string, path: string): ApiError {
  const { code, message, hint } = describeApiError(status, body, method, path)
  return new ApiError(status, code, message, hint, body)
}

type Opts = { query?: Query; body?: unknown; headers?: Record<string, string> }

export type Client = {
  url: string
  request<T = unknown>(method: string, path: string, o?: Opts): Promise<T>
  /** The response itself, for a streamed body (SSE); errors as request's. Up to 10 minutes. */
  stream(method: string, path: string, o?: Opts & { accept?: string }): Promise<Response>
}

const parseBody = (text: string): unknown => {
  try {
    return text ? JSON.parse(text) : undefined
  } catch {
    return text
  }
}

export function client(url: string, token: string | undefined, fetchImpl: typeof fetch = fetch): Client {
  const send = async (method: string, path: string, o: Opts, accept: string, timeoutMs: number) => {
    const u = new URL(url + path)
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v))
    const headers: Record<string, string> = { ...o.headers, accept, 'user-agent': `houston-cli/${VERSION}` }
    if (token) headers.authorization = `Bearer ${token}`
    if (o.body !== undefined) headers['content-type'] = 'application/json'
    let res: Response
    try {
      res = await fetchImpl(u, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string; errors?: { code?: string }[] } }).cause
      const why = cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message ?? (e as Error).name
      throw new ApiError(0, 'network', `Could not reach ${url} (${why}).`, 'Check the URL: `houston login --url <server>` or HOUSTON_URL.')
    }
    if (!res.ok) throw apiError(res.status, parseBody(await res.text()), method, path)
    return res
  }
  return {
    url,
    async request<T>(method: string, path: string, o: Opts = {}) {
      const res = await send(method, path, o, 'application/json', 60_000)
      return parseBody(await res.text()) as T
    },
    stream: (method, path, o = {}) => send(method, path, o, o.accept ?? 'text/event-stream', 600_000),
  }
}
