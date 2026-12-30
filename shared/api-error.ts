// What the API's `{ error, message?, issues? }` says to whoever asked: the CLI prints it, and the MCP server gives it to the
// client's model (in its own terms: worker/lib/mcp/errors.ts).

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
  invalid_echo_url: { message: 'Give Echo’s own https address, with nothing after it (https://echo.example.com).' },
  echo_key_needed: { message: 'Give the key of an app in Echo.', hint: 'Echo shows it once, when the app is made (Settings → Apps). A new address needs its key again.' },
  echo_refused: { message: 'Echo refused that key.', hint: 'Make a new one in Echo: Settings → Apps.' },
  echo_unreachable: { message: 'Echo didn’t answer at that address.' },
  echo_channel_needed: { message: 'That app posts to several channels in Echo, or to none: name one it may post to.' },
  echo_channel_unknown: { message: 'That app may not post to a channel of that name in Echo.' },
  invalid_address: { message: 'One of the email addresses isn’t valid.' },
  builtin: { message: 'Houston’s own dashboards can’t be deleted.', hint: 'Restore it with `houston dashboards reset <id>`.' },
  not_builtin: { message: 'Only houston’s own dashboards can be reset.' },
  invalid_config: { message: 'That config isn’t a drizzle-cube config (a dashboard needs portlets; a notebook blocks and messages).' },
  invalid_name: { message: 'Give it a name (at most 200 characters).' },
  email_disabled: { message: 'Email isn’t set up on this server.' },
}

type ErrorBody = { error?: string; message?: string; issues?: { path: string; message: string }[] }

export type ApiErrorText = { code: string; message: string; hint?: string }

export function describeApiError(status: number, body: unknown, method: string, path: string): ApiErrorText {
  const b = (body && typeof body === 'object' ? body : {}) as ErrorBody
  const code = b.error ?? `http_${status}`
  const known = Object.hasOwn(KNOWN, code) ? KNOWN[code] : undefined
  const issues = b.issues?.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')
  let message = known?.message ?? b.message ?? `${method} ${path}: ${code} (HTTP ${status})`
  if (known && b.message && code !== 'unauthorized' && code !== 'not_configured') message += ` ${b.message}`
  if (issues) message += ` ${issues}`
  if (code === 'not_found' && !known) message = path.includes('/admin/') ? 'Not found (or you are not an admin: admin routes answer 404 to everyone else).' : 'Not found.'
  if (code === 'unanswerable') message = `Can’t turn that into a query: ${b.message ?? 'no reason given'}`
  return { code, message, hint: known?.hint }
}
