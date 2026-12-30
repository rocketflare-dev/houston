-- A monitor's evaluations are claimed: `claim` goes up with every cron run that takes it and every edit, and a run
-- saves only while its claim is the latest. next_eval_at can't tell: two runs in one interval both move it to the
-- same boundary (worker/lib/monitors/store.ts).
ALTER TABLE monitor_state ADD COLUMN claim INTEGER NOT NULL DEFAULT 0;
