-- A third kind of channel, echo: config_json {"url", "key", "channelId", "channelName"}. The key is a secret, as a Slack
-- webhook URL is: never returned. SQLite can't change a CHECK, so `channels` is rebuilt. Dropping a table deletes its
-- rows, which cascades to what refers to them (who is alerted), and D1 can't switch that off: so the two tables that
-- refer to it are copied and dropped first, then made again as they were.
CREATE TABLE channels_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('email', 'slack', 'echo')),
  config_json TEXT NOT NULL,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO channels_new (id, name, kind, config_json, created_by, created_at, updated_at)
  SELECT id, name, kind, config_json, created_by, created_at, updated_at FROM channels;
CREATE TABLE monitor_channels_copy AS SELECT monitor_id, channel_id FROM monitor_channels;
CREATE TABLE issue_channels_copy AS SELECT project_id, channel_id FROM issue_channels;
DROP TABLE monitor_channels;
DROP TABLE issue_channels;
DROP TABLE channels;
ALTER TABLE channels_new RENAME TO channels;

CREATE TABLE monitor_channels (
  monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  PRIMARY KEY (monitor_id, channel_id)
) WITHOUT ROWID;
CREATE INDEX monitor_channels_channel ON monitor_channels (channel_id);
INSERT INTO monitor_channels (monitor_id, channel_id) SELECT monitor_id, channel_id FROM monitor_channels_copy;
DROP TABLE monitor_channels_copy;

-- Where a project's issue alerts go; none = alerts are off.
CREATE TABLE issue_channels (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, channel_id)
) WITHOUT ROWID;
CREATE INDEX issue_channels_channel ON issue_channels (channel_id);
INSERT INTO issue_channels (project_id, channel_id) SELECT project_id, channel_id FROM issue_channels_copy;
DROP TABLE issue_channels_copy;

-- When the monitor's alert began: set when its first group opens, null when none is open. It names the alert's one card
-- in Echo, which is changed as the alert goes on.
ALTER TABLE monitor_state ADD COLUMN alert_since INTEGER;
