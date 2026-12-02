import { schedulerBinding } from './scheduler-gate.ts';
import { nextWeekdayOccurrence, weekdaySchedule } from '../../../packages/shared/src/weekday-schedule.ts';
import type { SessionDb } from './auth.ts';
import { CANVAS_CONNECTION_ID, canvasStatus, unsealCanvasUrl } from './canvas-config.ts';
import type { CanvasEnv } from './canvas-config.ts';

export const SCHOOL_DAY_GOAL_ID = 'canvas-school-day';
type Row = { schedule_json: string; time_zone: string; status: 'active' | 'paused'; revision: number; next_run_at: number | null };
const columns = 'schedule_json, time_zone, status, revision, next_run_at';

function toGoal(row: Row | null) {
  if (!row) return null;
  const schedule = JSON.parse(row.schedule_json) as { localTime: string };
  return { localTime: schedule.localTime, timeZone: row.time_zone, status: row.status,
    revision: row.revision, nextRunAt: row.next_run_at };
}

export async function schoolDayGoalStatus(db: SessionDb, env: CanvasEnv) {
  const row = await db.prepare(`SELECT ${columns} FROM goals WHERE id = ?`).bind(SCHOOL_DAY_GOAL_ID).first<Row>();
  return { sourceReady: (await canvasStatus(db, env)).ready, dispatchEnabled: schedulerBinding(env) !== null, goal: toGoal(row) };
}

export async function updateSchoolDayGoal(db: SessionDb, env: CanvasEnv, input: unknown, now: number) {
  if (!input || typeof input !== 'object' || !('action' in input)) return 'invalid' as const;
  if (input.action === 'pause') {
    await db.prepare(`UPDATE goals SET status = 'paused', next_run_at = NULL, revision = revision + 1
      WHERE id = ? AND status = 'active'`).bind(SCHOOL_DAY_GOAL_ID).run();
    return 'updated' as const;
  }
  if (input.action !== 'save' || !('localTime' in input) || !('timeZone' in input)) return 'invalid' as const;
  const schedule = weekdaySchedule(input.localTime, input.timeZone);
  if (!schedule) return 'invalid' as const;
  const next = nextWeekdayOccurrence(now, schedule);
  if (!next) return 'invalid' as const;
  const source = await db.prepare(`SELECT config_revision, encrypted_config FROM connections
    WHERE id = ? AND kind = 'ical' AND enabled = 1`).bind(CANVAS_CONNECTION_ID)
    .first<{ config_revision: number; encrypted_config: string | null }>();
  if (!source?.encrypted_config || !await unsealCanvasUrl(source.encrypted_config, env)) return 'source_needed' as const;
  const row = await db.prepare(`
    INSERT INTO goals (id, source_id, title, schedule_json, time_zone, status, next_run_at)
    SELECT ?, id, 'School-day deadline check', ?, ?, 'active', ?
    FROM connections WHERE id = ? AND kind = 'ical' AND enabled = 1
      AND encrypted_config IS NOT NULL AND config_revision = ?
    ON CONFLICT(id) DO UPDATE SET source_id = excluded.source_id, schedule_json = excluded.schedule_json,
      time_zone = excluded.time_zone, status = 'active', next_run_at = excluded.next_run_at,
      revision = goals.revision + 1
    RETURNING revision
  `).bind(SCHOOL_DAY_GOAL_ID, JSON.stringify({ localTime: schedule.localTime }), schedule.timeZone,
    next, CANVAS_CONNECTION_ID, source.config_revision).first<{ revision: number }>();
  return row ? 'updated' as const : 'source_needed' as const;
}
