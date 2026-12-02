INSERT INTO connections (id, kind, label, enabled, encrypted_config)
  VALUES ('canvas-pilot', 'ical', 'Synthetic Canvas fixture', 1, 'not-a-real-credential');
INSERT INTO goals (id, source_id, title, schedule_json, time_zone, status, next_run_at)
  VALUES ('canvas-school-day', 'canvas-pilot', 'Synthetic weekday check',
    '{"localTime":"07:45"}', 'America/New_York', 'active', 1804855500000);
