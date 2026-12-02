import { nextWeekdayOccurrence } from '../../../packages/shared/src/weekday-schedule.ts';
import type { SessionDb } from './auth.ts';
import { CANVAS_CONNECTION_ID } from './canvas-config.ts';
import { SCHOOL_DAY_GOAL_ID } from './school-day-goal.ts';

type Due = { id: string; revision: number; next_run_at: number; config_revision: number; schedule_json: string; time_zone: string };
export type ScheduledOccurrence = { id: string };
export interface DeadlineWorkflow {
  create(options: { id: string; params: ScheduledOccurrence }): Promise<unknown>;
  get(id: string): Promise<{ status(): Promise<unknown> }>;
}

export async function dispatchDueDeadline(db: SessionDb, workflow: DeadlineWorkflow, tick: number, now: number) {
  if (!Number.isSafeInteger(tick) || tick <= 0 || !Number.isSafeInteger(now) || now <= 0) return 'not_due';
  const due = await db.prepare(`
    SELECT g.id, g.revision, g.next_run_at, c.config_revision, g.schedule_json, g.time_zone
    FROM goals AS g JOIN connections AS c ON c.id = g.source_id
    WHERE g.status = 'active' AND g.next_run_at IS NOT NULL AND g.next_run_at <= ?
      AND g.id = ? AND c.id = ? AND c.kind = 'ical' AND c.enabled = 1 AND c.encrypted_config IS NOT NULL
    ORDER BY g.next_run_at, g.id LIMIT 1
  `).bind(tick, SCHOOL_DAY_GOAL_ID, CANVAS_CONNECTION_ID).first<Due>();
  if (!due) return 'not_due';

  // Identity is tied to the planned occurrence, not the retry or the time the Worker started.
  const id = `${due.id}-${due.next_run_at}`;
  await db.prepare(`
    INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, source_revision)
    SELECT ?, g.id, g.revision, g.next_run_at, 'pending', ?, c.config_revision
    FROM goals AS g JOIN connections AS c ON c.id = g.source_id
    WHERE g.id = ? AND g.revision = ? AND g.next_run_at = ? AND g.status = 'active'
      AND c.id = ? AND c.config_revision = ? AND c.enabled = 1 AND c.encrypted_config IS NOT NULL
    ON CONFLICT(goal_id, scheduled_at) DO NOTHING
  `).bind(id, now, due.id, due.revision, due.next_run_at, CANVAS_CONNECTION_ID, due.config_revision).run();

  const pending = await db.prepare(`
    SELECT r.id, r.status FROM run_history AS r JOIN goals AS g ON g.id = r.goal_id
      JOIN connections AS c ON c.id = g.source_id
    WHERE r.id = ? AND r.status IN ('pending', 'running') AND g.status = 'active' AND g.revision = r.goal_revision
      AND g.next_run_at = r.scheduled_at AND c.config_revision = r.source_revision
      AND c.id = ? AND c.enabled = 1 AND c.encrypted_config IS NOT NULL
  `).bind(id, CANVAS_CONNECTION_ID).first<{ id: string; status: 'pending' | 'running' }>();
  if (!pending) return 'superseded';
  try {
    if (pending.status === 'pending') {
      await workflow.create({ id, params: { id } });
      return 'dispatched';
    }
  } catch {
    // A failed acknowledgement is not proof that the instance was never created.
  }

  try {
    const existing = await workflow.get(id);
    const state = await existing.status();
    const status = state && typeof state === 'object' && 'status' in state ? state.status : null;
    if (status === 'errored' || status === 'terminated' || status === 'complete') {
      // "Complete" without D1 completion is not success. Advance past the current tick
      // rather than blocking future school days or replaying a backlog after an outage.
      const schedule = JSON.parse(due.schedule_json) as { localTime: string };
      const next = nextWeekdayOccurrence(Math.max(tick, now), { localTime: schedule.localTime, timeZone: due.time_zone });
      if (!next) return 'retry';
      const diagnostic = status === 'complete' ? 'workflow_completed_without_commit' : `workflow_${status}`;
      await db.batch([
        db.prepare(`UPDATE run_history AS r SET status = 'failed', finished_at = ?, summary = ?
          WHERE r.id = ? AND r.status IN ('pending', 'running') AND EXISTS (
            SELECT 1 FROM goals AS g JOIN connections AS c ON c.id = g.source_id
            WHERE g.id = r.goal_id AND g.status = 'active' AND g.revision = r.goal_revision
              AND g.next_run_at = r.scheduled_at AND c.enabled = 1 AND c.config_revision = r.source_revision
          )`).bind(now, diagnostic, id),
        db.prepare(`UPDATE goals SET next_run_at = ? WHERE EXISTS (
          SELECT 1 FROM run_history AS r JOIN connections AS c ON c.id = goals.source_id
          WHERE r.id = ? AND r.status = 'failed' AND r.summary = ? AND r.goal_id = goals.id
            AND goals.status = 'active' AND goals.revision = r.goal_revision AND goals.next_run_at = r.scheduled_at
            AND c.enabled = 1 AND c.config_revision = r.source_revision
        )`).bind(next, id, diagnostic),
      ]);
      return 'terminal';
    }
    if (status === 'queued' || status === 'running' || status === 'waiting' ||
        status === 'paused' || status === 'waitingForPause' || status === 'waitingForResume') return 'dispatched';
    return 'retry';
  } catch { return 'retry'; }
}
