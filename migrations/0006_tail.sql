-- Live tail: while a project has tail sockets open, its Tail Durable Object keeps tail_until (epoch ms) in the future
-- (refreshed by its alarm) and sets it to 0 when the last one closes. Ingest forwards rows to the object only while
-- tail_until > now (read at most every 10 s per isolate).
CREATE TABLE tail_state (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  tail_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
