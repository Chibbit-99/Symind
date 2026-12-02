-- Single-owner personal pilot. Private endpoints are added only with auth.
CREATE TABLE owner_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  time_zone TEXT NOT NULL,
  quiet_hours_json TEXT NOT NULL DEFAULT '{}',
  study_hours_json TEXT NOT NULL DEFAULT '{}'
) STRICT;

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ical', 'ics_import')),
  label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  encrypted_config TEXT,
  last_success_at INTEGER,
  imported_at INTEGER,
  CHECK (kind != 'ics_import' OR (encrypted_config IS NULL AND imported_at IS NOT NULL))
) STRICT;

CREATE TABLE source_records (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  title TEXT NOT NULL,
  starts_at INTEGER,
  deadline_at INTEGER,
  all_day_date TEXT,
  source_url TEXT,
  revision_hash TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, provider_id)
) STRICT;
CREATE INDEX source_records_deadline_idx ON source_records (deadline_at, all_day_date);

CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  source_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  schedule_json TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  next_run_at INTEGER
) STRICT;
CREATE INDEX goals_due_idx ON goals (next_run_at, id) WHERE status = 'active' AND next_run_at IS NOT NULL;

CREATE TABLE run_history (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  goal_revision INTEGER NOT NULL CHECK (goal_revision > 0),
  scheduled_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'skipped')),
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  summary TEXT,
  UNIQUE (goal_id, scheduled_at)
) STRICT;

CREATE TABLE inbox_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run_history(id) ON DELETE CASCADE,
  change_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_url TEXT,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  UNIQUE (run_id, change_id)
) STRICT;
CREATE INDEX inbox_recent_idx ON inbox_items (created_at DESC, id);
