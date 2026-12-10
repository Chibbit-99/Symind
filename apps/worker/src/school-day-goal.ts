import { schedulerBinding } from './scheduler-gate.ts';
import { nextWeekdayOccurrence, weekdaySchedule } from '../../../packages/shared/src/weekday-schedule.ts';
import type { SessionDb } from './auth.ts';
import { CANVAS_CONNECTION_ID, unsealCanvasUrl } from './canvas-config.ts';
import type { CanvasEnv } from './canvas-config.ts';

export const SCHOOL_DAY_GOAL_ID = 'canvas-school-day';
type Row = { schedule_json: string; time_zone: string; status: 'active' | 'paused'; revision: number; next_run_at: number | null };
export const goalReviewHeader = 'X-Symind-Goal-Review';
const supportedRevision = (value: number) => Number.isSafeInteger(value) && value > 0;

function parseReviewedVersion(value: string | null) {
  const match = value && /^v1\.([1-9][0-9]{0,15})\.(none|[1-9][0-9]{0,15})$/.exec(value);
  if (!match) return null;
  const source = Number(match[1]);
  const goal = match[2] === 'none' ? 0 : Number(match[2]);
  return supportedRevision(source) && (goal === 0 || supportedRevision(goal)) ? { source, goal } : null;
}

function toGoal(row: Row | null) {
  if (!row) return null;
  const schedule = JSON.parse(row.schedule_json) as { localTime: string };
  return { localTime: schedule.localTime, timeZone: row.time_zone, status: row.status,
    revision: row.revision, nextRunAt: row.next_run_at };
}

export async function schoolDayGoalStatus(db: SessionDb, env: CanvasEnv) {
  // Capture both generations from one database snapshot. The header is a
  // comparison value, not authentication or a cache validator for this DTO.
  const row = await db.prepare(`
    SELECT g.id AS goal_id, g.schedule_json, g.time_zone, g.status, g.revision, g.next_run_at,
      c.config_revision AS source_revision, c.encrypted_config
    FROM (SELECT 1) AS snapshot
    LEFT JOIN goals g ON g.id = ?
    LEFT JOIN connections c ON c.id = ? AND c.kind = 'ical' AND c.enabled = 1
  `).bind(SCHOOL_DAY_GOAL_ID, CANVAS_CONNECTION_ID).first<Row & {
    goal_id: string | null; source_revision: number | null; encrypted_config: string | null;
  }>();
  const goal = toGoal(row?.goal_id ? row : null);
  const sourceReady = Boolean(row?.encrypted_config && await unsealCanvasUrl(row.encrypted_config, env));
  const source = row?.source_revision;
  const reviewVersion = sourceReady && typeof source === 'number' && supportedRevision(source) &&
    (!goal || supportedRevision(goal.revision)) ? `v1.${source}.${goal?.revision ?? 'none'}` : null;
  return { projection: { sourceReady, dispatchEnabled: schedulerBinding(env) !== null, goal }, reviewVersion };
}

export async function updateSchoolDayGoal(db: SessionDb, env: CanvasEnv, input: unknown, now: number, reviewVersion: string | null) {
  if (!input || typeof input !== 'object' || !('action' in input)) return 'invalid' as const;
  if (input.action === 'pause') {
    await db.prepare(`UPDATE goals SET status = 'paused', next_run_at = NULL, revision = revision + 1
      WHERE id = ? AND status = 'active'`).bind(SCHOOL_DAY_GOAL_ID).run();
    return 'updated' as const;
  }
  if (input.action !== 'save' || !('localTime' in input) || !('timeZone' in input)) return 'invalid' as const;
  const reviewed = parseReviewedVersion(reviewVersion);
  if (!reviewed) return 'review_required' as const;
  const schedule = weekdaySchedule(input.localTime, input.timeZone);
  if (!schedule) return 'invalid' as const;
  const next = nextWeekdayOccurrence(now, schedule);
  if (!next) return 'invalid' as const;
  const source = await db.prepare(`SELECT config_revision, encrypted_config FROM connections
    WHERE id = ? AND kind = 'ical' AND enabled = 1`).bind(CANVAS_CONNECTION_ID)
    .first<{ config_revision: number; encrypted_config: string | null }>();
  if (source?.config_revision !== reviewed.source) return 'review_stale' as const;
  if (!source.encrypted_config || !await unsealCanvasUrl(source.encrypted_config, env)) return 'source_needed' as const;
  const row = await db.prepare(`
    INSERT INTO goals (id, source_id, title, schedule_json, time_zone, status, next_run_at)
    SELECT ?, id, 'School-day deadline check', ?, ?, 'active', ?
    FROM connections WHERE id = ? AND kind = 'ical' AND enabled = 1
      AND encrypted_config IS NOT NULL AND config_revision = ?
      AND COALESCE((SELECT revision FROM goals WHERE id = ?), 0) = ?
    ON CONFLICT(id) DO UPDATE SET source_id = excluded.source_id, schedule_json = excluded.schedule_json,
      time_zone = excluded.time_zone, status = 'active', next_run_at = excluded.next_run_at,
      revision = goals.revision + 1
    RETURNING revision
  `).bind(SCHOOL_DAY_GOAL_ID, JSON.stringify({ localTime: schedule.localTime }), schedule.timeZone,
    next, CANVAS_CONNECTION_ID, reviewed.source, SCHOOL_DAY_GOAL_ID, reviewed.goal).first<{ revision: number }>();
  return row ? 'updated' as const : 'review_stale' as const;
}
