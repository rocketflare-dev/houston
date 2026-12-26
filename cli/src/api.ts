// The houston API over fetch: `Authorization: Bearer hsc_…`, JSON in and out, and the server's `{ error, message?,
// issues? }` turned into a CliError with a hint and an exit code.
import { CliError, EXIT } from './errors.ts'
import { VERSION } from './version.ts'

export type Query = Record<string, string | number | boolean | undefined | null>

/** What each error code means to someone at a terminal. */
const KNOWN: Record<string, { message: string; hint?: string }> = {
  unauthorized: { message: 'Not signed in, or the CLI token was revoked or expired.', hint: 'Run `houston login`.' },
  project_required: { message: 'This command needs a project.', hint: 'Pass --project <slug>, set HOUSTON_PROJECT, or run `houston projects use <slug>`.' },
  project_not_found: { message: 'No such project.', hint: 'See `houston projects list`.' },
  not_configured: { message: 'Basin SQL isn’t configured on this server (CF_ACCOUNT_ID, BASIN_BUCKET, BASIN_SQL_TOKEN), so there is nothing to search.', hint: 'Ask whoever runs the server; ingest and tail still work.' },
  invalid_hash: { message: 'A query hash is 32 hex characters.', hint: 'It is the span attribute houston.db.query_hash.' },
  sql_not_stored: { message: 'This server keeps no query texts (it has no DATA bucket binding).', hint: 'The SQL is in the spans’ own attributes: `houston trace <id> --json`.' },
  timeout: { message: 'The query took too long.', hint: 'Narrow the window (--since 15m) or add filters.' },
  unavailable: { message: 'Basin SQL is unavailable right now.', hint: 'Try again shortly.' },
  bad_query: { message: 'Basin couldn’t run that query.' },
  window_too_large: { message: 'Cube queries cover at most 30 days.', hint: 'Narrow the dateRange (or inDateRange filter) on the ts dimension.' },
  invalid_window: { message: 'That time range can’t be used.' },
  rate_limited: { message: 'Too many questions; slow down.' },
  invalid_message: { message: 'Ask a question (at most 4000 characters).' },
  model_unavailable: { message: 'The model behind `ask` is unavailable right now.' },
  model_unsupported: { message: 'The server’s AI_MODEL isn’t a supported model.' },
  last_admin: { message: 'There must always be at least one enabled admin.' },
  slug_taken: { message: 'That slug is used by another project.' },
  no_sign_in_method: { message: 'No sign-in method is on (magic links and Google are both off), so nobody could accept an invite.' },
  invalid_webhook: { message: 'Slack webhooks must be https://hooks.slack.com/services/…' },
  invalid_address: { message: 'One of the email addresses isn’t valid.' },
  builtin: { message: 'Houston’s own dashboards can’t be deleted.', hint: 'Restore it with `houston dashboards reset <id>`.' },
  not_builtin: { message: 'Only houston’s own dashboards can be reset.' },
  invalid_config: { message: 'That config isn’t a drizzle-cube config (a dashboard needs portlets; a notebook blocks and messages).' },
  invalid_name: { message: 'Give it a name (at most 200 characters).' },
  email_disabled: { message: 'Email isn’t set up on this server.' },
}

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

type ErrorBody = { error?: string; message?: string; issues?: { path: string; message: string }[] }

export function apiError(status: number, body: unknown, method: string, path: string): ApiError {
  const b = (body && typeof body === 'object' ? body : {}) as ErrorBody
  const code = b.error ?? `http_${status}`
  const known = KNOWN[code]
  const issues = b.issues?.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')
  let message = known?.message ?? b.message ?? `${method} ${path}: ${code} (HTTP ${status})`
  if (known && b.message && code !== 'unauthorized' && code !== 'not_configured') message += ` ${b.message}`
  if (issues) message += ` ${issues}`
  if (code === 'not_found' && !known) message = path.includes('/admin/') ? 'Not found (or you are not an admin: admin routes answer 404 to everyone else).' : 'Not found.'
  if (code === 'unanswerable') message = `Can’t turn that into a query: ${b.message ?? 'no reason given'}`
  return new ApiError(status, code, message, known?.hint, body)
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
