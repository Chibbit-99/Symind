import type { CanvasActivityEntry } from '../../../packages/shared/src/contracts.ts';
import type { SessionDb } from './auth.ts';
import { SCHOOL_DAY_GOAL_ID } from './school-day-goal.ts';

type Row = {
  scheduled_at: number;
  finished_at: number | null;
  status: string;
  summary: string | null;
  is_current: number | null;
};

function outcome(row: Row): CanvasActivityEntry['outcome'] {
  if (row.status === 'pending' || row.status === 'running') {
    return row.is_current === 1 ? (row.status === 'pending' ? 'queued' : 'started') : 'superseded';
  }
  if (row.status === 'completed') {
    switch (row.summary) {
      case 'baseline': return 'baseline';
      case 'no_change': return 'quiet';
      case 'deadline_moved':
      case 'deadline_passed':
      case 'deadline_added':
      case 'deadline_updates': return 'updated';
      default: return 'completed';
    }
  }
  if (row.status === 'skipped') return 'skipped';
  switch (row.summary) {
    case 'too_large': return 'capacity';
    case 'configuration':
    case 'unavailable':
    case 'rate_limited':
    case 'rejected':
    case 'invalid_calendar': return 'source_failed';
    case 'workflow_dispatch_timeout': return 'dispatch_expired';
    default: return 'workflow_failed';
  }
}

export async function canvasActivity(db: SessionDb): Promise<{ entries: CanvasActivityEntry[] }> {
  // The (goal_id, scheduled_at) unique index serves this bounded newest-first query.
  // Do not return provider text, claim/lease data, or raw internal diagnostics.
  const { results } = await db.prepare(`
    SELECT r.scheduled_at, r.finished_at, r.status, r.summary,
      (g.status = 'active' AND r.goal_revision = g.revision AND r.scheduled_at = g.next_run_at
        AND c.enabled = 1 AND r.source_revision = c.config_revision) AS is_current
    FROM run_history AS r JOIN goals AS g ON g.id = r.goal_id
    LEFT JOIN connections AS c ON c.id = g.source_id
    WHERE r.goal_id = ? ORDER BY r.scheduled_at DESC LIMIT 20
  `).bind(SCHOOL_DAY_GOAL_ID).all<Row>();
  return { entries: results.map(row => ({
    scheduledAt: row.scheduled_at, finishedAt: row.finished_at, outcome: outcome(row),
  })) };
}
