-- The MCP server's sign-in (OAuth 2.1, worker/lib/mcp/): clients, authorization requests, connections and their tokens.
-- Whether the server is on is `mcp_enabled` in app_state ('0' = off; no row = on).

-- A cache of each client's metadata document: client_id is the document's https URL. Read again once a day old, so a
-- row can go at any time. redirect_uris is a JSON array.
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);

-- One authorization request, from /oauth/authorize to its end. Pending until expires_at. An approval sets user_id,
-- grant_id (the connection the code will make) and the code (SHA-256, code_expires_at). consumed_at: declined, or the
-- code was presented, rightly or not. claim names the one exchange that won the code.
CREATE TABLE oauth_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  grant_id TEXT UNIQUE,
  code_hash TEXT UNIQUE,
  code_expires_at INTEGER,
  consumed_at INTEGER,
  claim TEXT
);
CREATE INDEX oauth_requests_expires ON oauth_requests (expires_at);
CREATE INDEX oauth_requests_user ON oauth_requests (user_id);

-- One connection: a user, through one client, bound to the URL it was made for (resource). Made when its code is
-- exchanged. Ends at expires_at, 30 days after last_used_at (stamped at most once a minute), or when revoked.
-- scopes are space-separated.
CREATE TABLE mcp_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoke_reason TEXT
);
CREATE INDEX mcp_grants_user ON mcp_grants (user_id);

-- A connection's access and refresh tokens (kind), by SHA-256. A refresh token is spent once (used_at);
-- successor_sealed is then the pair it was exchanged for, encrypted under the spent token itself, for a retry.
CREATE TABLE mcp_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES mcp_grants (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  successor_sealed TEXT
);
CREATE INDEX mcp_tokens_grant ON mcp_tokens (grant_id);
CREATE INDEX mcp_tokens_expires ON mcp_tokens (expires_at);
