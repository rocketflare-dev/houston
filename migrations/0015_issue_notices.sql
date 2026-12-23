-- Issue notices are announced in rounds. An issue that needs one (issues.pending_notice) takes its project's current
-- round; the cron announces a round and starts the next in one transaction, then clears what it announced a bounded
-- number of rows at a time. So a leftover, whose round is over, is never announced again (worker/lib/issues/notify.ts).
ALTER TABLE issue_alerts ADD COLUMN notice_round INTEGER NOT NULL DEFAULT 0;
-- pending_notice's round; means nothing without one
ALTER TABLE issues ADD COLUMN notice_round INTEGER NOT NULL DEFAULT 0;
-- the cron's work list, by round; still written only when a notice is set or cleared
DROP INDEX issues_pending;
CREATE INDEX issues_pending ON issues (project_id, notice_round) WHERE pending_notice IS NOT NULL;
