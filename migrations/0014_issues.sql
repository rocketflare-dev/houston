-- Issues: errors grouped at ingest (worker/lib/issues/). id = hash of project, service, env and fingerprint
-- (shared/issues/fingerprint.ts). type, title, culprit, version, message and stack are the latest occurrence's; the last
-- two are the only event text kept in D1, and come last so that lists never read past them. pending_notice: what the
-- cron has still to announce (new, regressed). resolved_at and resolved_by outlive a regression, not a reopen by hand.
CREATE TABLE issues (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  env TEXT, -- NULL: sent without one
  kind TEXT NOT NULL CHECK (kind IN ('exception', 'log')),
  type TEXT, -- NULL for a log
  title TEXT NOT NULL,
  culprit TEXT,
  fingerprint_version INTEGER NOT NULL,
  version TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  regressed_at INTEGER,
  pending_notice TEXT CHECK (pending_notice IN ('new', 'regressed')),
  message TEXT NOT NULL,
  stack TEXT
);
-- the list; the only index a repeated error writes to (last_seen moves)
CREATE INDEX issues_project_status_seen ON issues (project_id, status, last_seen);
-- the list's filters and the size cap's count, without reading the rows; written once per issue
CREATE INDEX issues_project_service_env ON issues (project_id, service, env);
-- the cron's work list; empty most of the time
CREATE INDEX issues_pending ON issues (project_id) WHERE pending_notice IS NOT NULL;

-- The versions an issue was seen in: a resolved issue reopens for one that isn't here.
CREATE TABLE issue_versions (
  issue_id TEXT NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (issue_id, version)
) WITHOUT ROWID;

-- Occurrences per hour (epoch ms of its start), by the signal that carried them: one failure often sends both a log
-- and a span, so an hour's count is the larger of the two.
CREATE TABLE issue_buckets (
  issue_id TEXT NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  logs INTEGER NOT NULL DEFAULT 0,
  spans INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (issue_id, hour)
) WITHOUT ROWID;
-- for pruning by age; written once per issue and hour
CREATE INDEX issue_buckets_hour ON issue_buckets (hour);

-- Recent occurrences as pointers into the telemetry, no text. slot = minute % 20, so at most 20 an issue.
CREATE TABLE issue_samples (
  issue_id TEXT NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
  slot INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('logs', 'spans')),
  trace_id TEXT,
  span_id TEXT,
  version TEXT,
  PRIMARY KEY (issue_id, slot)
) WITHOUT ROWID;

-- Issue alert settings per project; no row = the defaults. include_logs: alert on new log-only issues too.
-- env: only this environment (NULL = every one).
CREATE TABLE issue_alerts (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  include_logs INTEGER NOT NULL DEFAULT 0,
  env TEXT,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Where a project's issue alerts go; none = alerts are off.
CREATE TABLE issue_channels (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, channel_id)
) WITHOUT ROWID;
CREATE INDEX issue_channels_channel ON issue_channels (channel_id);
