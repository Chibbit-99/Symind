INSERT INTO goals (id, title, schedule_json, time_zone, status)
VALUES ('inbox-fixture-goal', 'Inbox fixture', '{}', 'UTC', 'paused');

INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at)
VALUES ('inbox-fixture-run', 'inbox-fixture-goal', 1, 1804665600000, 'completed', 1804665600000);

INSERT INTO inbox_items (id, run_id, change_id, title, source_url, created_at)
VALUES ('inbox-fixture-run:event-assignment-41', 'inbox-fixture-run', 'event-assignment-41', 'Deadline moved: <em>Synthetic maths</em>',
  'https://symind-fixture.instructure.com/calendar?month=03&year=2027#assignment_41', 1804665600000);

INSERT INTO goals (id, title, schedule_json, time_zone, status)
VALUES ('canvas-school-day', 'Canvas activity fixture', '{"localTime":"07:45"}', 'UTC', 'paused');

INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, finished_at, summary)
VALUES ('activity-fixture-run', 'canvas-school-day', 1, 1804665600000, 'completed',
  1804665600000, 1804665600010, 'no_change');
