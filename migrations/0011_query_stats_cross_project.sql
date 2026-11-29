-- query_stats.project_id becomes nullable: NULL is a cross-project cube query (every project). SQLite can't drop a
-- NOT NULL in place, so the table is rebuilt with the same columns, foreign key (ON DELETE CASCADE) and index.
CREATE TABLE query_stats_new (
  id INTEGER PRIMARY KEY,
  project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  bytes_scanned INTEGER NOT NULL DEFAULT 0,
  files_scanned INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
INSERT INTO query_stats_new (id, project_id, kind, at, ms, bytes_scanned, files_scanned, rows, error)
  SELECT id, project_id, kind, at, ms, bytes_scanned, files_scanned, rows, error FROM query_stats;
DROP TABLE query_stats;
ALTER TABLE query_stats_new RENAME TO query_stats;
CREATE INDEX query_stats_project_at ON query_stats (project_id, at);
