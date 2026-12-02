-- Temporary working set, not a study archive or raw provider feed.
CREATE TABLE canvas_working_cache (
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  config_revision INTEGER NOT NULL CHECK (config_revision > 0),
  attempted_at INTEGER NOT NULL CHECK (attempted_at > 0),
  succeeded_at INTEGER CHECK (succeeded_at <= attempted_at),
  diagnostic TEXT CHECK (diagnostic IN ('configuration', 'unavailable', 'rate_limited',
    'rejected', 'too_large', 'invalid_calendar')),
  records_json TEXT NOT NULL CHECK (json_valid(records_json) AND json_type(records_json) = 'array'
    AND json_array_length(records_json) <= 64 AND length(CAST(records_json AS BLOB)) <= 98304),
  CHECK (diagnostic IS NOT NULL OR (succeeded_at IS NOT NULL AND succeeded_at = attempted_at)),
  CHECK (succeeded_at IS NOT NULL OR json_array_length(records_json) = 0)
) STRICT;

-- Clear cached material in the same transaction that removes or replaces the credential.
CREATE TRIGGER clear_obsolete_canvas_working_cache
AFTER UPDATE OF config_revision, enabled ON connections
WHEN NEW.config_revision != OLD.config_revision OR NEW.enabled != OLD.enabled
BEGIN
  DELETE FROM canvas_working_cache WHERE connection_id = NEW.id;
END;
