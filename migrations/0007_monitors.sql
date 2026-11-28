-- Notification channels, shared by every project. config_json: email {"to": ["a@example.com", …]}, slack {"url": "…"}.
-- A Slack webhook URL is a secret: the API never returns it (write-only, masked on read).
CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('email', 'slack')),
  config_json TEXT NOT NULL,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- A monitor: a query (signal, filters, search) aggregated over a window, compared with a threshold, per group when
-- group_by is set. Spec rules live in shared/monitors.ts. muted_until: notifications off until then (null = not muted).
CREATE TABLE monitors (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  query_json TEXT NOT NULL, -- {"signal", "filters", "search"?}
  agg_fn TEXT NOT NULL,
  agg_field TEXT,
  group_by TEXT,
  op TEXT NOT NULL CHECK (op IN ('gt', 'gte', 'lt', 'lte')),
  threshold REAL NOT NULL,
  recovery REAL,
  window_ms INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL,
  renotify_ms INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  muted_until INTEGER,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX monitors_project ON monitors (project_id, name);

CREATE TABLE monitor_channels (
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  PRIMARY KEY (monitor_id, channel_id)
) WITHOUT ROWID;
CREATE INDEX monitor_channels_channel ON monitor_channels (channel_id);

-- One row per monitor: the summary state (its worst group's, or error when the last query failed) and the schedule.
-- state: ok, firing, resolved, no_data, error. errors: failed evaluations in a row.
CREATE TABLE monitor_state (
  monitor_id TEXT PRIMARY KEY REFERENCES monitors (id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  last_value REAL,
  last_eval_at INTEGER,
  next_eval_at INTEGER NOT NULL,
  window_from INTEGER,
  window_to INTEGER,
  errors INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
) WITHOUT ROWID;
CREATE INDEX monitor_state_due ON monitor_state (next_eval_at);

-- Per group (group_key '' when the monitor has no group-by): the state machine's state. open: an alert is out and no
-- resolved notice has followed.
CREATE TABLE monitor_groups (
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  group_key TEXT NOT NULL,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  value REAL,
  open INTEGER NOT NULL DEFAULT 0,
  notified_at INTEGER,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (monitor_id, group_key)
) WITHOUT ROWID;

-- State changes, per group (group_key null: the monitor's own error state), with what was measured. notice: the
-- notification it sent (firing, resolved, no_data, renotify), null when silent or muted.
CREATE TABLE alert_events (
  id INTEGER PRIMARY KEY,
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  group_key TEXT,
  at INTEGER NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  value REAL,
  threshold REAL NOT NULL,
  window_from INTEGER NOT NULL,
  window_to INTEGER NOT NULL,
  notice TEXT,
  error TEXT
);
CREATE INDEX alert_events_monitor_at ON alert_events (monitor_id, at);
CREATE INDEX alert_events_at ON alert_events (at);
