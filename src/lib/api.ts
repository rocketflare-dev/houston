export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public detail?: string,
  ) {
    super(code)
  }
}

/** JSON in, JSON out; non-2xx throws ApiError with the server's `error` code. */
export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch('/api' + path, {
    signal: init.signal,
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: 'same-origin',
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string; issues?: { path: string; message: string }[] }
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? data.issues?.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; '))
  return data as T
}

export const errorText = (e: unknown): string => {
  if (!(e instanceof ApiError)) return 'Something went wrong.'
  const known: Record<string, string> = {
    invalid_email: 'That doesn’t look like an email address.',
    email_disabled: 'Email sign-in isn’t set up on this server.',
    last_admin: 'There must always be at least one admin.',
    no_sign_in_method: 'No sign-in method is on (magic links and Google are both off), so nobody could accept an invite.',
    slug_taken: 'That slug is already used by another project.',
    invalid_slug: 'Slugs are lowercase letters, numbers and dashes.',
    invalid_name: 'Give it a name.',
    used: 'This link has already been used. Ask for a new one.',
    expired: 'This link has expired. Ask for a new one.',
    invalid: 'This link isn’t valid. Ask for a new one.',
    not_configured: 'Basin SQL isn’t configured on this server (CF_ACCOUNT_ID, BASIN_BUCKET, BASIN_SQL_TOKEN), so there is nothing to search yet.',
    invalid_hash: 'That isn’t a query hash.',
    sql_not_stored: 'This server has no bucket for query texts (the DATA binding).',
    timeout: 'The query took too long. Narrow the time range or add filters.',
    bad_query: 'Basin couldn’t run that query.',
    unavailable: 'Basin SQL is unavailable right now. Try again shortly.',
    unauthorized: 'Basin SQL refused the server’s token.',
    invalid_query: 'That query isn’t valid.',
    project_not_found: 'That project doesn’t exist.',
    project_required: 'Pick a project first.',
    not_found: 'Nothing found.',
  }
  return known[e.code] ?? `Request failed (${e.status}).`
}

/** The API path with the current project as `?project=` (every query route needs it). */
export const withProject = (path: string, project: string) => path + (path.includes('?') ? '&' : '?') + 'project=' + encodeURIComponent(project)
