import type { SessionDb } from './auth.ts';
import { SCHOOL_DAY_GOAL_ID } from './school-day-goal.ts';

const quietHistoryMs = 30 * 86_400_000;
const candidatesPerBatch = 64;
const maxDeletes = 16;

export async function pruneCanvasQuietHistory(db: SessionDb, anchorId: unknown, now: number): Promise<number> {
  if (typeof anchorId !== 'string' || !/^canvas-school-day-\d{1,15}$/.test(anchorId) ||
      !Number.isSafeInteger(now) || now <= quietHistoryMs) return 0;
  // The retained, current anchor fences replays. Bound the indexed candidate
  // scan independently of deletions and check children in the same statement.
  // Never use the run's cascading foreign key to remove an Inbox item.
  const { results } = await db.prepare(`
    WITH candidates AS MATERIALIZED (
      SELECT id, scheduled_at FROM run_history
      WHERE goal_id = ? AND status = 'completed' AND summary IN ('baseline', 'no_change')
        AND finished_at < ?
      ORDER BY finished_at, id LIMIT ?
    )
    DELETE FROM run_history WHERE id IN (
      SELECT candidate.id FROM candidates AS candidate
      WHERE candidate.scheduled_at < (
        SELECT scheduled_at FROM run_history WHERE id = ? AND goal_id = ?
          AND status IN ('completed', 'failed') AND finished_at IS NOT NULL
      )
      AND NOT EXISTS (SELECT 1 FROM goals WHERE id = ? AND next_run_at = candidate.scheduled_at)
      AND NOT EXISTS (SELECT 1 FROM inbox_items WHERE run_id = candidate.id)
      LIMIT ?
    )
    RETURNING id
  `).bind(SCHOOL_DAY_GOAL_ID, now - quietHistoryMs, candidatesPerBatch, anchorId, SCHOOL_DAY_GOAL_ID, SCHOOL_DAY_GOAL_ID, maxDeletes)
    .all<{ id: string }>();
  return results.length;
}
