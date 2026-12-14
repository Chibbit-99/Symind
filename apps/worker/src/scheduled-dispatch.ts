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

const dispatchWindow = 60 * 60_000;

async function finishFailedDispatch(db: SessionDb, due: Due, id: string, tick: number, now: number, diagnostic: string) {
  const schedule = JSON.parse(due.schedule_json) as { localTime: string };
  const next = nextWeekdayOccurrence(Math.max(tick, now), { localTime: schedule.localTime, timeZone: due.time_zone });
  if (!next) return 'retry' as const;
  const timedOut = diagnostic === 'workflow_dispatch_timeout' ? 1 : 0;
  await db.batch([
    db.prepare(`UPDATE run_history AS r SET status = 'failed', finished_at = ?, summary = ?, lease_until = NULL
      WHERE r.id = ? AND r.status IN ('pending', 'running')
        AND (? = 0 OR (r.created_at <= ? AND (r.status = 'pending' OR COALESCE(r.lease_until, 0) <= ?)))
        AND EXISTS (
          SELECT 1 FROM goals AS g JOIN connections AS c ON c.id = g.source_id
          WHERE g.id = r.goal_id AND g.status = 'active' AND g.revision = r.goal_revision
            AND g.next_run_at = r.scheduled_at AND c.enabled = 1 AND c.config_revision = r.source_revision
        )`).bind(now, diagnostic, id, timedOut, now - dispatchWindow, now),
    db.prepare(`UPDATE goals SET next_run_at = ? WHERE EXISTS (
      SELECT 1 FROM run_history AS r JOIN connections AS c ON c.id = goals.source_id
      WHERE r.id = ? AND r.status = 'failed' AND r.summary = ? AND r.goal_id = goals.id
        AND goals.status = 'active' AND goals.revision = r.goal_revision AND goals.next_run_at = r.scheduled_at
        AND c.enabled = 1 AND c.config_revision = r.source_revision
    )`).bind(next, id, diagnostic),
  ]);
  return 'terminal' as const;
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
    SELECT r.status, r.created_at, r.lease_until FROM run_history AS r JOIN goals AS g ON g.id = r.goal_id
      JOIN connections AS c ON c.id = g.source_id
    WHERE r.id = ? AND r.status IN ('pending', 'running') AND g.status = 'active' AND g.revision = r.goal_revision
      AND g.next_run_at = r.scheduled_at AND c.config_revision = r.source_revision
      AND c.id = ? AND c.enabled = 1 AND c.encrypted_config IS NOT NULL
  `).bind(id, CANVAS_CONNECTION_ID).first<{ status: 'pending' | 'running'; created_at: number; lease_until: number | null }>();
  if (!pending) {
    // A feed replacement or schedule edit can leave this due slot occupied by an
    // earlier revision. Keep its identity fenced and let later weekdays dispatch.
    // A concurrent pause, edit, completed dispatch or missing slot is a no-op.
    const schedule = JSON.parse(due.schedule_json) as { localTime: string };
    const next = nextWeekdayOccurrence(Math.max(tick, now), { localTime: schedule.localTime, timeZone: due.time_zone });
    if (next) {
      await db.prepare(`
        UPDATE goals AS g SET next_run_at = ?
        WHERE g.id = ? AND g.status = 'active' AND g.revision = ? AND g.next_run_at = ?
          AND EXISTS (
            SELECT 1 FROM run_history AS r JOIN connections AS c ON c.id = g.source_id
            WHERE r.id = ? AND r.goal_id = g.id AND r.scheduled_at = g.next_run_at
              AND c.id = ? AND c.kind = 'ical' AND c.enabled = 1
              AND c.encrypted_config IS NOT NULL AND c.config_revision = ?
              AND (r.goal_revision IS NOT g.revision OR r.source_revision IS NOT c.config_revision)
          )
      `).bind(next, due.id, due.revision, due.next_run_at, id, CANVAS_CONNECTION_ID, due.config_revision).run();
    }
    return 'superseded';
  }
  if (pending.created_at + dispatchWindow <= now && (pending.status === 'pending' || (pending.lease_until ?? 0) <= now)) {
    // The budget begins at first dispatch, not the old scheduled time after an outage.
    // The transaction rechecks the lease and revisions before retiring the occurrence.
    return finishFailedDispatch(db, due, id, tick, now, 'workflow_dispatch_timeout');
  }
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
      const diagnostic = status === 'complete' ? 'workflow_completed_without_commit' : `workflow_${status}`;
      return await finishFailedDispatch(db, due, id, tick, now, diagnostic);
    }
    if (status === 'queued' || status === 'running' || status === 'waiting' ||
        status === 'paused' || status === 'waitingForPause' || status === 'waitingForResume') return 'dispatched';
    return 'retry';
  } catch { return 'retry'; }
}
