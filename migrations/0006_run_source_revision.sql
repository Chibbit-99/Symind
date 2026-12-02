-- Pending occurrences keep the revision of the approved connection they were reserved for.
ALTER TABLE run_history ADD COLUMN source_revision INTEGER CHECK (source_revision > 0);
