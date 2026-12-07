-- Previous successful pilot deadline dates only; separate from the display projection
-- and the longer seen-ID history. Existing rows leave these dates unknown.
ALTER TABLE canvas_working_cache ADD COLUMN previous_deadline_dues_json TEXT
CHECK (previous_deadline_dues_json IS NULL OR (
  json_valid(previous_deadline_dues_json) AND json_type(previous_deadline_dues_json) IS 'array'
  AND json_array_length(previous_deadline_dues_json) = 2
  AND json_type(previous_deadline_dues_json, '$[0]') IS 'integer'
  AND json_type(previous_deadline_dues_json, '$[1]') IS 'array'
  AND json_array_length(previous_deadline_dues_json, '$[1]') <= 48
  AND length(CAST(previous_deadline_dues_json AS BLOB)) <= 4608
));
