import { CliSyntaxError } from '../../shared/query/cli-filters.ts'

// Exit codes: 0 ok · 1 error · 2 not signed in · 3 not found · 4 invalid input (400/422) · 5 server unavailable.
export const EXIT = { ok: 0, error: 1, auth: 2, notFound: 3, invalid: 4, unavailable: 5 } as const

export class CliError extends Error {
  exitCode: number
  hint?: string
  body?: unknown
  constructor(message: string, o: { exitCode?: number; hint?: string; body?: unknown } = {}) {
    super(message)
    this.exitCode = o.exitCode ?? EXIT.error
    this.hint = o.hint
    this.body = o.body
  }
}

/** Runs shared code that checks arguments: what it refuses is exit 4. */
export function toInvalid<T>(fn: () => T, hint?: string): T {
  try {
    return fn()
  } catch (e) {
    if (e instanceof CliSyntaxError) throw new CliError(e.message, { exitCode: EXIT.invalid, hint })
    throw e
  }
}
