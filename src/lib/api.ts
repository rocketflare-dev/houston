export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}

/** JSON in, JSON out; non-2xx throws ApiError with the server's `error` code. */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch('/api' + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: 'same-origin',
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error')
  return data as T
}

export const errorText = (e: unknown): string => {
  if (!(e instanceof ApiError)) return 'Something went wrong.'
  const known: Record<string, string> = {
    invalid_email: 'That doesn’t look like an email address.',
    email_disabled: 'Email sign-in isn’t set up on this server.',
    last_admin: 'There must always be at least one admin.',
    slug_taken: 'That slug is already used by another project.',
    invalid_slug: 'Slugs are lowercase letters, numbers and dashes.',
    invalid_name: 'Give it a name.',
    used: 'This link has already been used. Ask for a new one.',
    expired: 'This link has expired. Ask for a new one.',
    invalid: 'This link isn’t valid. Ask for a new one.',
  }
  return known[e.code] ?? `Request failed (${e.status}).`
}
