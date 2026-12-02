-- Stored feed changes and removals get a new revision so future runs can reject stale work.
ALTER TABLE connections ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 1 CHECK (config_revision > 0);
