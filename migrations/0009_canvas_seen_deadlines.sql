-- Compact working-set IDs, not a full calendar archive. NULL means that the
-- first successful post-upgrade snapshot must establish a new baseline.
ALTER TABLE canvas_working_cache ADD COLUMN seen_deadlines_json TEXT
CHECK (seen_deadlines_json IS NULL OR (
  json_valid(seen_deadlines_json) AND json_type(seen_deadlines_json) = 'array'
  AND json_array_length(seen_deadlines_json) <= 192 AND length(CAST(seen_deadlines_json AS BLOB)) <= 12288
));
