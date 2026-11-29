-- Dashboards: a drizzle-cube DashboardConfig (config_json) over the cubes. project_id NULL = cross-project (every
-- project), else that project only. Shared by every signed-in user; created_by splits the lists into Mine and Others.
-- builtin: the name of a dashboard houston ships ('overview'), NULL for user dashboards; one row per name.
CREATE TABLE dashboards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  builtin TEXT UNIQUE,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX dashboards_project ON dashboards (project_id, updated_at);
CREATE INDEX dashboards_owner ON dashboards (created_by, updated_at);

-- Notebooks: a drizzle-cube NotebookConfig (blocks and chat) in config_json; scope and ownership as dashboards.
CREATE TABLE notebooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX notebooks_project ON notebooks (project_id, updated_at);
CREATE INDEX notebooks_owner ON notebooks (created_by, updated_at);
