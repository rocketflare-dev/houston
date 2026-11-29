-- ask_calls also logs notebook questions (POST /api/cube/agent/chat): `kind` is ask or notebook, a notebook call may be
-- cross-project (project_id NULL = every project) and runs several model turns (`turns`; `ms` is their sum). The rate
-- limit counts per user and kind. SQLite can't drop a NOT NULL in place, so the table is rebuilt with the same
-- columns, foreign keys (ON DELETE CASCADE) and index.
CREATE TABLE ask_calls_new (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'ask',
  at INTEGER NOT NULL,
  model TEXT NOT NULL,
  ms INTEGER,
  turns INTEGER,
  outcome TEXT NOT NULL DEFAULT 'pending',
  error TEXT
);
INSERT INTO ask_calls_new (id, user_id, project_id, at, model, ms, outcome, error)
  SELECT id, user_id, project_id, at, model, ms, outcome, error FROM ask_calls;
DROP TABLE ask_calls;
ALTER TABLE ask_calls_new RENAME TO ask_calls;
CREATE INDEX ask_calls_user_at ON ask_calls (user_id, kind, at);
