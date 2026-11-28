-- One row per question asked (POST /api/query/ask): who, which model, how long, and how it went. Also the rate limit
-- (rows per user in the last minute). outcome: pending (in flight), ok, repaired (valid after one retry), failed (no
-- valid query), refused (the model said the question isn't one for this data), error (the model call failed). Kept 30 days.
CREATE TABLE ask_calls (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  model TEXT NOT NULL,
  ms INTEGER,
  outcome TEXT NOT NULL DEFAULT 'pending',
  error TEXT
);
CREATE INDEX ask_calls_user_at ON ask_calls (user_id, at);
