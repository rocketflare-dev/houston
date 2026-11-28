-- One-off facts about this install. admin_bootstrapped_at: ADMIN_EMAIL has been used (it only works once).
CREATE TABLE app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
