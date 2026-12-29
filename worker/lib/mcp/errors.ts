// What went wrong with a tool call, as the client's model reads it: `{ error, message, hint? }`. The words are the
// CLI's, said in terms of tools and arguments. Never a stack, nor the text of an unexpected error.
import { describeApiError } from '../../../shared/api-error'
import { CliSyntaxError } from '../../../shared/query/cli-filters'
import type { ApiFailure } from '../../../shared/statement-sql'

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message)
  }
}

/** A refusal of houston's API. */
export class ToolApiError extends ToolError implements ApiFailure {
  constructor(
    readonly status: number,
    code: string,
    message: string,
    hint?: string,
  ) {
    super(code, message, hint)
  }
}

/** `--all-projects` → `all_projects`; `houston issues list` (in backticks, with its arguments) → `issues_list`. */
export const forTools = (s: string) =>
  s
    .replace(/`houston ([a-z][a-z-]*(?: [a-z][a-z-]*(?=[\s`]))?)[^`]*`/g, (_, command: string) => `\`${command.replace(/[ -]/g, '_')}\``)
    .replace(/(^|[\s(/])--([a-z][a-z-]*)/g, (_, before: string, name: string) => before + name.replace(/-/g, '_'))

/** Where the CLI's advice is about the CLI's own setup. */
const HINTS: Record<string, string> = {
  project_required: 'Pass project; projects_list has the slugs.',
  timeout: 'Use a shorter window (since: 15m) or more filters.',
  unknown_channel: 'channels_list has the ids.',
  invalid_mute: 'At most 30d; leave for out to mute until unmuted.',
}

export function apiFailure(status: number, body: unknown, method: string, path: string): ToolApiError {
  const e = describeApiError(status, body, method, path)
  // drizzle-cube answers a sentence, not a code
  if (!/^\w+$/.test(e.code)) return new ToolApiError(status, status < 500 ? 'invalid_query' : 'unavailable', e.code)
  const hint = Object.hasOwn(HINTS, e.code) ? HINTS[e.code] : (e.hint ?? (status >= 500 ? 'Try again later.' : undefined))
  return new ToolApiError(status, e.code, e.message, hint)
}

export type ErrorAnswer = { error: string; message: string; hint?: string }

export function errorAnswer(e: unknown): ErrorAnswer {
  if (e instanceof ToolError) return { error: e.code, message: forTools(e.message), ...(e.hint && { hint: forTools(e.hint) }) }
  if (e instanceof CliSyntaxError) return { error: 'invalid_arguments', message: forTools(e.message) }
  return { error: 'internal', message: 'The tool failed.', hint: 'Try again later.' }
}
