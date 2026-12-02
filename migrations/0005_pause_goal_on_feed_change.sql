-- A saved permission/schedule must not automatically migrate to a different subscription.
CREATE TRIGGER pause_canvas_goals_on_feed_change
AFTER UPDATE OF config_revision, enabled ON connections
WHEN NEW.config_revision != OLD.config_revision OR NEW.enabled != OLD.enabled
BEGIN
  UPDATE goals SET status = 'paused', next_run_at = NULL, revision = revision + 1
  WHERE source_id = NEW.id AND status = 'active';
END;
