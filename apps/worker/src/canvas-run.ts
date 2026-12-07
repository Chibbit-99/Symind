import {
  canvasDeadlineNotices, previousCanvasDuePayload, readPreviousCanvasDues, rememberCanvasDeadlines,
} from './canvas-deadline-notices.ts';
import { nextWeekdayOccurrence } from '../../../packages/shared/src/weekday-schedule.ts';
import type { SessionDb } from './auth.ts';
import { canvasCachePayload } from './canvas-cache.ts';
import { CANVAS_CONNECTION_ID } from './canvas-config.ts';
import type { CanvasEnv } from './canvas-config.ts';
import { readCanvasSnapshot } from './canvas-snapshot.ts';
import type { CanvasRecord } from './canvas-snapshot.ts';
import { SCHOOL_DAY_GOAL_ID } from './school-day-goal.ts';

const leaseMs = 90_000;
type Input = {
  created_at: number; scheduled_at: number; config_revision: number; encrypted_config: string;
  time_zone: string; schedule_json: string; prior_at: number | null; last_ok: number | null;
  records_json: string | null; seen_deadlines_json: string | null; previous_deadline_dues_json: string | null;
  goal_revision: number; previous_goal_revision: number | null;
};
type Transport = NonNullable<Parameters<typeof readCanvasSnapshot>[2]>;

export async function runCanvasOccurrence(
  db: SessionDb, env: CanvasEnv, id: string, options: { clock?: () => number; transport?: Transport } = {},
) {
  if (!/^canvas-school-day-\d{1,15}$/.test(id) || /\s/.test(id)) return 'not_current';
  const clock = options.clock ?? Date.now;
  const began = clock();
  const token = crypto.randomUUID();
  const claimed = await db.prepare(`
    UPDATE run_history AS r SET status = 'running', started_at = COALESCE(started_at, ?),
      claim_token = ?, lease_until = ?
    WHERE r.id = ? AND (r.status = 'pending' OR (r.status = 'running' AND r.lease_until <= ?))
      AND EXISTS (SELECT 1 FROM goals g JOIN connections c ON c.id = g.source_id
        WHERE g.id = r.goal_id AND g.id = ? AND g.status = 'active' AND g.revision = r.goal_revision
          AND g.next_run_at = r.scheduled_at AND c.id = ? AND c.config_revision = r.source_revision
          AND c.enabled = 1 AND c.encrypted_config IS NOT NULL)
    RETURNING id
  `).bind(began, token, began + leaseMs, id, began, SCHOOL_DAY_GOAL_ID, CANVAS_CONNECTION_ID)
    .first<{ id: string }>();
  if (!claimed) {
    const active = await db.prepare(`SELECT 1 AS held FROM run_history r JOIN goals g ON g.id = r.goal_id
      WHERE r.id = ? AND r.status = 'running' AND g.status = 'active' AND g.revision = r.goal_revision
        AND g.next_run_at = r.scheduled_at`).bind(id).first<{ held: number }>();
    return active ? 'busy' : 'not_current';
  }
  const input = await db.prepare(`
    SELECT r.created_at, r.scheduled_at, c.config_revision, c.encrypted_config,
      g.time_zone, g.schedule_json, k.attempted_at AS prior_at, k.succeeded_at AS last_ok, k.records_json,
      r.goal_revision, k.seen_deadlines_json, k.previous_deadline_dues_json,
      (SELECT old.goal_revision FROM run_history old
        WHERE old.goal_id = r.goal_id AND old.source_revision = r.source_revision
          AND old.status = 'completed' AND old.finished_at <= k.succeeded_at
          AND old.scheduled_at < r.scheduled_at AND old.scheduled_at >= r.scheduled_at - 32 * 86400000
        ORDER BY old.scheduled_at DESC LIMIT 1) AS previous_goal_revision
    FROM run_history r JOIN goals g ON g.id = r.goal_id JOIN connections c ON c.id = g.source_id
    LEFT JOIN canvas_working_cache k ON k.connection_id = c.id AND k.config_revision = c.config_revision
    WHERE r.id = ? AND r.status = 'running' AND r.claim_token = ? AND r.lease_until > ?
      AND g.status = 'active' AND g.revision = r.goal_revision AND g.next_run_at = r.scheduled_at
      AND c.id = ? AND c.enabled = 1 AND c.config_revision = r.source_revision AND c.encrypted_config IS NOT NULL
  `).bind(id, token, clock(), CANVAS_CONNECTION_ID).first<Input>();
  if (!input) return 'not_current';
  const snapshot = await readCanvasSnapshot(input.encrypted_config, env, options.transport, undefined, 'pilot');
  const finished = clock();
  if (finished >= began + leaseMs) return 'busy';
  const observed = Math.max(finished, (input.prior_at ?? 0) + 1);
  const schedule = JSON.parse(input.schedule_json) as { localTime: string };
  const next = nextWeekdayOccurrence(Math.max(input.scheduled_at, input.created_at, finished),
    { localTime: schedule.localTime, timeZone: input.time_zone });
  if (!next) throw new Error('Current weekday schedule could not be resolved.');
  const payload = snapshot.ok ? canvasCachePayload(snapshot.records, observed, input.time_zone) :
    input.records_json ?? '[]';
  const known = input.seen_deadlines_json === null ? null : new Set(JSON.parse(input.seen_deadlines_json) as string[]);
  const seen = snapshot.ok ? JSON.stringify(rememberCanvasDeadlines(snapshot.records, known)) : input.seen_deadlines_json;
  const previousDuePayload = snapshot.ok ? previousCanvasDuePayload(snapshot.records, observed) : input.previous_deadline_dues_json;
  const sameSchedule = input.goal_revision === input.previous_goal_revision;
  const dueById = snapshot.ok && sameSchedule ? readPreviousCanvasDues(input.previous_deadline_dues_json, input.last_ok) : null;
  const previousDues = dueById?.size ? {
    dueById, projectedIds: new Set((JSON.parse(payload) as CanvasRecord[]).map(record => record.uid)),
  } : null;
  const changes = snapshot.ok && input.last_ok !== null ?
    canvasDeadlineNotices(JSON.parse(input.records_json ?? '[]') as CanvasRecord[], snapshot.records,
      input.last_ok, observed, input.time_zone, sameSchedule, known, previousDues) : { notices: [], summary: 'baseline' };
  const { notices } = changes;
  const summary = snapshot.ok ? changes.summary : snapshot.reason;
  const terminal = snapshot.ok ? 'completed' : 'failed';

  // Every downstream write selects this exact fenced terminal transition. The batch is
  // one transaction: an old worker cannot write a snapshot or inbox if the claim,
  // approved source, goal schedule, or baseline has changed.
  const committed = `
    SELECT r.id FROM run_history r JOIN goals g ON g.id = r.goal_id
    JOIN connections c ON c.id = g.source_id
    WHERE r.id = ? AND r.claim_token = ? AND r.status = ? AND r.finished_at = ?
      AND g.status = 'active' AND g.revision = r.goal_revision AND g.next_run_at = r.scheduled_at
      AND c.id = 'canvas-pilot' AND c.enabled = 1 AND c.config_revision = r.source_revision
  `;
  const guard = [id, token, terminal, finished] as const;
  await db.batch([
    db.prepare(`UPDATE run_history AS r SET status = ?, finished_at = ?, summary = ?, lease_until = NULL
      WHERE r.id = ? AND r.claim_token = ? AND r.status = 'running' AND r.lease_until > ?
        AND EXISTS (SELECT 1 FROM goals g JOIN connections c ON c.id = g.source_id
          WHERE g.id = r.goal_id AND g.status = 'active' AND g.revision = r.goal_revision
            AND g.next_run_at = r.scheduled_at AND c.id = ? AND c.enabled = 1 AND c.config_revision = r.source_revision
            AND COALESCE((SELECT attempted_at FROM canvas_working_cache k WHERE k.connection_id = c.id
                AND k.config_revision = c.config_revision), -1) = ?)
    `).bind(terminal, finished, summary, id, token, finished, CANVAS_CONNECTION_ID, input.prior_at ?? -1),
    db.prepare(`
      INSERT INTO canvas_working_cache (connection_id, config_revision, attempted_at, succeeded_at,
        diagnostic, records_json, seen_deadlines_json, previous_deadline_dues_json)
      SELECT ?, ?, ?, NULLIF(?, -1), NULLIF(?, ''), ?, NULLIF(?, ''), NULLIF(?, '') WHERE EXISTS (${committed})
      ON CONFLICT (connection_id) DO UPDATE SET attempted_at = excluded.attempted_at,
        succeeded_at = excluded.succeeded_at, diagnostic = excluded.diagnostic, records_json = excluded.records_json,
        seen_deadlines_json = excluded.seen_deadlines_json, previous_deadline_dues_json = excluded.previous_deadline_dues_json
    `).bind(CANVAS_CONNECTION_ID, input.config_revision, observed,
      snapshot.ok ? observed : (input.last_ok ?? -1), snapshot.ok ? '' : snapshot.reason, payload, seen ?? '', previousDuePayload ?? '', ...guard),
    db.prepare(`
      INSERT INTO inbox_items (id, run_id, change_id, title, source_url, created_at)
      SELECT r.id || ':' || json_extract(j.value, '$.key'), r.id, json_extract(j.value, '$.key'),
        json_extract(j.value, '$.title'), json_extract(j.value, '$.url'), ?
        FROM (${committed}) AS r CROSS JOIN json_each(?) AS j WHERE 1
      ON CONFLICT (run_id, change_id) DO NOTHING
    `)
      .bind(finished, ...guard, JSON.stringify(notices)),
    db.prepare(`UPDATE goals SET next_run_at = ? WHERE id = ? AND EXISTS (${committed})`)
      .bind(next, SCHOOL_DAY_GOAL_ID, ...guard),
  ]);
  const committedRun = await db.prepare('SELECT status FROM run_history WHERE id = ? AND claim_token = ? AND finished_at = ?')
    .bind(id, token, finished).first<{ status: string }>();
  return committedRun?.status === terminal ? terminal : 'not_current';
}
