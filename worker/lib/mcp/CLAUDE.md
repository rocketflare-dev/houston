# worker/lib/mcp/

The MCP server's sign-in (OAuth 2.1 with PKCE), its connections and its switch. `/mcp` itself isn't built yet: it
answers 404. Public routes: `worker/oauth.ts`; the user's side: `worker/connections.ts`. Tables: `migrations/0017_mcp.sql`.
Shapes the SPA and CLI share: `shared/mcp.ts`. Tests: `../mcp-routes.test.ts` (the real app), `clients.test.ts`, `seal.test.ts`.

## Files
- `clients.ts`: a client is its metadata document (`client_id` is the document's https URL); there is no registration.
  `clientIdUrl` and `isPublicHostname` (no private hosts), `fetchDocument` (redirects refused, 10 s, 5 KB, JSON, must
  name itself, must work without a secret), `resolveClient` (cached a day; a failed refetch fails, an old copy never
  stands in), `redirectAllowed` (exact, or loopback on any port).
- `oauth.ts`: authorize, the decision, code exchange, refresh, revoke. `seal.ts`: a refresh's retry (below).
- `store.ts`: connections and tokens in D1, `accessFor` (the one place a raw access token becomes a user), the switch, the URLs, pruning.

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
`app_state.mcp_enabled`: `'0'` is off, no row is on; `mcpEnabled(db)` reads it on every request. Off: authorize shows a
page (503), consent answers 403 `mcp_disabled`, `/oauth/token` 503 `temporarily_unavailable`. Revoking, the connection
list and the `/.well-known/` documents still work, and connections are kept.

## Pruning (`pruneMcp`, hourly from the cron)
One bounded statement each: requests a day after they expire (until then a code used twice is noticed), expired tokens,
connections 30 days after they ended, stale clients no request names.
