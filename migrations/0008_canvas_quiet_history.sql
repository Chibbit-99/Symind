-- Candidate scan for bounded maintenance of disposable Canvas run summaries.
-- Inbox-bearing, failed and unfinished runs are not retention candidates.
CREATE INDEX canvas_quiet_retention_idx ON run_history (goal_id, finished_at, id)
WHERE status = 'completed' AND summary IN ('baseline', 'no_change');
