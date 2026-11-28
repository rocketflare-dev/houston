-- One row per Basin SQL query: what it cost (bytes_scanned is roughly what's billed) and how long it took.
-- kind: events, aggregate, histogram, facet, trace, services; error: null when it worked, else the error kind.
CREATE TABLE query_stats (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  bytes_scanned INTEGER NOT NULL DEFAULT 0,
  files_scanned INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX query_stats_project_at ON query_stats (project_id, at);

-- Top values per project, signal, field and window (5 min). values_json: [{ value, count }].
CREATE TABLE facet_cache (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  signal TEXT NOT NULL,
  field TEXT NOT NULL,
  window TEXT NOT NULL,
  values_json TEXT NOT NULL,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, signal, field, window)
) WITHOUT ROWID;

-- Saved queries: an AST (shared/query/ast.ts) with a name, shared by the team like projects are.
CREATE TABLE saved_queries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  query_json TEXT NOT NULL,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX saved_queries_project ON saved_queries (project_id, name);
