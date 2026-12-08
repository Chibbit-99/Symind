import type { CanvasToday } from '../../../packages/shared/src/contracts.ts';
import type { SessionDb } from './auth.ts';
import { projectCanvasObservation } from './canvas-cache.ts';
import { CANVAS_CONNECTION_ID, canvasOrigin } from './canvas-config.ts';
import type { CanvasEnv } from './canvas-config.ts';
import { canvasSource } from './canvas-snapshot.ts';
import { schedulerBinding } from './scheduler-gate.ts';
import { SCHOOL_DAY_GOAL_ID } from './school-day-goal.ts';

const quarterHour = 15 * 60_000;

type Row = {
  time_zone: string | null;
  next_run_at: number | null;
  goal_status: 'active' | 'paused' | null;
  attempted_at: number | null;
  succeeded_at: number | null;
  diagnostic: string | null;
  records_json: string | null;
  latest_failed_at: number | null;
};

export async function canvasToday(db: SessionDb, env: CanvasEnv, now: number): Promise<CanvasToday> {
  const origin = canvasOrigin(env.CANVAS_ORIGIN);
  const disconnected: CanvasToday = {
    state: 'disconnected', schedule: 'unscheduled', timeZone: 'UTC', nextCheckAt: null, lastSuccess: null, deadlines: [],
  };
  if (!origin) return disconnected;
  const row = await db.prepare(`
    SELECT g.time_zone, g.next_run_at, g.status AS goal_status, k.attempted_at, k.succeeded_at, k.diagnostic, k.records_json,
      (SELECT CASE WHEN r.status = 'failed' THEN r.finished_at END
       FROM run_history r WHERE r.goal_id = g.id AND r.source_revision = c.config_revision
       AND r.status IN ('completed', 'failed') ORDER BY r.scheduled_at DESC LIMIT 1) AS latest_failed_at
    FROM connections c
    LEFT JOIN canvas_working_cache k ON k.connection_id = c.id AND k.config_revision = c.config_revision
    LEFT JOIN goals g ON g.source_id = c.id AND g.id = ?
    WHERE c.id = ? AND c.kind = 'ical' AND c.enabled = 1 AND c.encrypted_config IS NOT NULL
  `).bind(SCHOOL_DAY_GOAL_ID, CANVAS_CONNECTION_ID).first<Row>();
  if (!row) return disconnected;

  const timeZone = row.time_zone ?? 'UTC';
  const nextCheckAt = row.next_run_at;
  // Schedule capability is separate from prior sync results and never dispatches.
  const schedule = row.goal_status === 'paused' ? 'paused' : row.goal_status !== 'active' ? 'unscheduled' :
    schedulerBinding(env) === null ? 'held' : nextCheckAt === null ? 'unscheduled' : 'armed';
  const observation = projectCanvasObservation(row, now, timeZone);
  const { lastSuccess } = observation;
  const failed = observation.outcome === 'failed' ||
    (row.latest_failed_at !== null && row.latest_failed_at >= (observation.attemptedAt ?? 0));
  // Leave one full Cron interval after the first eligible tick for dispatch and completion.
  const overdue = nextCheckAt !== null && now >= Math.ceil(nextCheckAt / quarterHour) * quarterHour + quarterHour;
  const state = observation.outcome === 'capacity' ? 'capacity' : failed ? 'failed' : overdue ? 'overdue' :
    lastSuccess === null ? 'waiting' : nextCheckAt === null ? 'paused' : 'current';

  const deadlines = observation.records.flatMap(({ kind, when, title, sourceUrl }) =>
    kind === 'deadline' && when.kind !== 'floating' ?
      [{ title, due: { kind: when.kind, value: when.value }, sourceUrl: canvasSource(sourceUrl, origin)?.href ?? null }] : []);
  return { state, schedule, lastSuccess, nextCheckAt, timeZone, deadlines };
}
