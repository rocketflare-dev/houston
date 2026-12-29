# worker/lib/mcp/

The MCP server: `/mcp` (`worker/mcp.ts`) and its tools, one per CLI command; and its sign-in (OAuth 2.1 with PKCE), its
connections and its switch. The sign-in's public routes: `worker/oauth.ts`; the user's side: `worker/connections.ts`. Tables: `migrations/0017_mcp.sql`.
Shapes the SPA and CLI share: `shared/mcp.ts`. Tests: `../mcp-server.test.ts` (`/mcp` through the Worker, every
tool), `cli/src/tools.test.ts` (a command and its tool ask the API the same), `../mcp-routes.test.ts` (sign-in), `errors.test.ts`, `clients.test.ts`, `seal.test.ts`.

## Files
- `clients.ts`: a client is its metadata document (`client_id` is the document's https URL); there is no registration.
  `clientIdUrl` and `isPublicHostname` (no private hosts), `fetchDocument` (redirects refused, 10 s, 5 KB, JSON, must
  name itself, must work without a secret), `resolveClient` (cached a day; a failed refetch fails, an old copy never
  stands in), `redirectAllowed` (exact, or loopback on any port).
- `oauth.ts`: authorize, the decision, code exchange, refresh, revoke. `seal.ts`: a refresh's retry (below).
- `store.ts`: connections and tokens in D1, `accessFor` (the one place a raw access token becomes a user), the switch, the URLs, pruning.

- `server.ts`: the server one request gets: name, icons, instructions, the caller's tools, and `callTool` (limit, arguments, run, notice, cap).
- `tool.ts`: what a tool is, and the arguments tools share. `tools/`: one file per CLI command file; `tools/index.ts` is
  the list, which the parity check reads without the SDK.
- `api.ts`: a tool's way to the API, in process and as the caller. `errors.ts`: any failure as `{ error, message, hint? }`, flags and commands reworded as arguments and tools.

## A request to /mcp (`worker/mcp.ts`)
Stateless Streamable HTTP, answers buffered. In this order: CORS (any origin, no credentials), a foreign `Origin` 403, POST only
(405; a listen subscription too), 2 MiB of body (413), the switch (403 `mcp_disabled`), the caller (401 with `WWW-Authenticate`),
batches (400), then the SDK. It is imported there and nowhere else, so neither the Worker's startup nor the
parity check loads it (elsewhere: `import type`).
- The caller is an access token (`accessFor`) or a CLI token (`hsc_`, both scopes). Never a cookie.
- A tool calls the API's own routes through `app.fetch`, so scope, validation and admin checks are the routes'. The request is signed in by
  identity: `asMcp` (`worker/auth/session.ts`) keeps it in a WeakMap `authenticate` looks in. Never signal it with a header.
- `MCP_LIMIT` counts `tools/call`, per connection or CLI token; past it the answer is a tool error the model can read.
- Admin tools are not listed for others. A read-only connection sees the write tools and gets 403 `insufficient_scope`.
- An answer is a line saying it is data, then JSON, cut at 60,000 characters (`RESULT_MAX`) with a sentence saying so.
- The icons are files in `public/` on the install's own origin; a test holds them to the type and size stated.

## Tools
The checklist for adding one, and how to describe it: `.claude/rules/mcp.md`.
- The rule: a command and its tool ship together (`cli/src/tools.ts`: `COMMAND_TOOLS`, `NO_TOOL` with a reason, `CLI_ONLY_OPTIONS`;
  checked by `cli/src/parity.test.ts` and the edit hook). Named after the command, arguments after its flags in snake_case.
- Same request, defaults and kept answer as the command's `--json`: put what they share in `shared/`, not in both. The one
  difference: row searches (`logs`, `spans`, `events` of a name, `saved_run`, `ask` with `run`) give 20 rows, not 100 (`ROWS_LIMIT`).
- To add one: `tool({ name, title, description, input, writes, run })` in the command's file under `tools/`, add it to that file's list, name
  it in `COMMAND_TOOLS`, and add a case to `cli/src/tools.test.ts` and `../mcp-server.test.ts`. `writes: true` (with `destructive` or `idempotent` where so) is all the scope check needs.
- A write says in its description what it changes, and ends with `ON_REQUEST` (shared with the team, only when asked). `destructive`:
  it overwrites or deletes (deletes, updates, edits, resets, `issues_alerts_set`); not creates, mutes or triage, which can be undone.
  `idempotent`: a second identical call changes nothing more (so not creates, nor a mute, whose `for` counts from now).
- One request like the command's, or two where the command reads first: `monitors_edit` lays its arguments over the saved spec,
  `issues_alerts_set` over the current settings. A file-reading flag (`--config @file`, `--spec`) is the value itself.
- `issues alerts` is two tools, as its flags turn a read into a write; `channel: []` is `--no-channel`.
- Where a model could take silence for success, a tool says more than its command: `[]` empties `monitors_edit`'s `filters` and
  `channel` (the CLI needs `--spec` for that), `saved_update` refuses query arguments without `signal` (the CLI drops them), and
  `issues_alerts_set` refuses a call that changes nothing (there the command reads).
- `../mcp-server.test.ts` runs every write tool and refuses each on a read-only connection, from the list: a new one needs a case there.
- `input` is strict: an unknown argument is refused. Descriptions are one or two sentences for a model choosing among all of them.

## Flow
1. `GET /oauth/authorize`: until the client and its `redirect_uri` are checked, an error is a page of ours, never a
   redirect; after that it goes back to the client with `error`, `state` and `iss`. S256 is required and `resource` must be
   `<origin>/mcp`. The request is kept 10 minutes; at most 500 undecided ones.
2. The browser goes to `/consent?request=<id>` in the app, whose login gate signs people in first. The page shows the
   claimed name, the document's host, where it returns to, the scopes, and a warning when every registered redirect is
   loopback. Every connection is approved; nothing is remembered.
3. An approval binds the request to that user and makes the code (60 s, hash only). The connection (`mcp_grants`) is made
   when the code is exchanged, so an approval nobody collects leaves none. Approving the same app twice makes two connections.
4. Tokens: access `hsm_…` (1 h), refresh `hsmr_…` (as long as the connection). A connection ends 30 days after its last
   use, 90 days after it was made, when revoked, or when its user is disabled or deleted (`endConnections`).

## Rules to hold
- D1 has no interactive transactions. A code and a refresh token are claimed by a conditional `UPDATE`, in one `db.batch`
  with `INSERT … SELECT` statements that hold only if this claim won (`oauth_requests.claim`; the freshly sealed
  `successor_sealed`) and the connection is `LIVE` in that statement. Never claim in one call and insert in another.
- A code presented wrongly is spent. A code presented twice ends the connection it made.
- A spent refresh token presented again ends the connection, except within 30 s while its successor is unused: then it
  gets the same pair, which is how a lost answer or two refreshes at once don't cost a sign-in.
- Everything about the user (disabled, admin) is read live, never copied to the connection.
- Tokens and codes are stored as SHA-256 only, and never logged. Client text is shown as text.
- `error: invalid_grant` makes clients drop their sign-in: use it only when the connection is really over.

## The switch
`app_state.mcp_enabled`: `'0'` is off, no row is on; `mcpEnabled(db)` reads it on every request. Off: `/mcp` answers 403 `mcp_disabled`, authorize shows a
page (503), consent answers 403 `mcp_disabled`, `/oauth/token` 503 `temporarily_unavailable`. Revoking, the connection
list and the `/.well-known/` documents still work, and connections are kept.

## Pruning (`pruneMcp`, hourly from the cron)
One bounded statement each: requests a day after they expire (until then a code used twice is noticed), expired tokens,
connections 30 days after they ended, stale clients no request names.
