-- Command-line sign-in: a pending login (device code) a signed-in user confirms in the browser, and the tokens it mints.

-- device_hash = SHA-256 of the device code the CLI holds and polls with; user_code is what both sides show.
-- user_id and confirmed_at are set by the confirm; used_at when the poll collected the token (single use).
CREATE TABLE cli_logins (
  device_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  confirmed_at INTEGER,
  used_at INTEGER
);

-- token_hash = SHA-256 of the raw `hsc_` token (shown to the CLI once); prefix is its first characters.
-- expires_at slides: each use (stamped at most once a minute) moves it to 90 days from then.
CREATE TABLE cli_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX cli_tokens_user ON cli_tokens (user_id);
