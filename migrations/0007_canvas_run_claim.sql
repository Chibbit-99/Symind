-- A short claim fences retrying or overlapping Workflow executions.
ALTER TABLE run_history ADD COLUMN claim_token TEXT;
ALTER TABLE run_history ADD COLUMN lease_until INTEGER CHECK (lease_until > 0);
ALTER TABLE run_history ADD COLUMN started_at INTEGER CHECK (started_at > 0);
