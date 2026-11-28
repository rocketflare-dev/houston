-- Daily ingest counters per project and signal (one upsert per request). day = UTC midnight, epoch ms.
-- accepted: rows handed to the stream; rejected: rows refused by validation (reported back as partial success);
-- failed: valid rows whose send() threw; bytes: request bodies as received; sent_bytes: row JSON sent to the stream.
CREATE TABLE ingest_stats (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  signal TEXT NOT NULL CHECK (signal IN ('logs', 'traces', 'metrics')),
  requests INTEGER NOT NULL DEFAULT 0,
  accepted INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  sent_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, day, signal)
) WITHOUT ROWID;
