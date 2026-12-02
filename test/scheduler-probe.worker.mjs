import { WorkflowEntrypoint } from 'cloudflare:workers';
import { dispatchDueDeadline } from '../apps/worker/src/scheduled-dispatch.ts';
import { nextWeekdayOccurrence } from '../packages/shared/src/weekday-schedule.ts';

export class SchedulerProbe extends WorkflowEntrypoint {
  async run(event, step) {
    // Test-only completion. No provider traffic, inbox write, or production binding.
    await step.do('complete local scheduler probe', async () => {
      const { DB } = this.env;
      const id = event.payload.id;
      const current = await DB.prepare(`
        SELECT r.scheduled_at, g.schedule_json, g.time_zone
          FROM run_history r JOIN goals g ON g.id = r.goal_id
          JOIN connections c ON c.id = g.source_id
          WHERE r.id = ? AND r.status = 'pending' AND g.status = 'active'
            AND g.revision = r.goal_revision AND g.next_run_at = r.scheduled_at
            AND c.enabled = 1 AND c.config_revision = r.source_revision
      `).bind(id).first();
      if (!current) return;
      const next = nextWeekdayOccurrence(current.scheduled_at, {
        localTime: JSON.parse(current.schedule_json).localTime, timeZone: current.time_zone,
      });
      if (!next) throw new Error('The local fixture has an invalid weekday schedule.');
      await DB.batch([
        DB.prepare(`UPDATE run_history AS r SET status = 'completed', finished_at = ?, summary = 'local_probe'
          WHERE r.id = ? AND r.status = 'pending' AND EXISTS (
            SELECT 1 FROM goals g JOIN connections c ON c.id = g.source_id WHERE g.id = r.goal_id
            AND g.status = 'active' AND g.revision = r.goal_revision AND g.next_run_at = r.scheduled_at
            AND c.enabled = 1 AND c.config_revision = r.source_revision)`).bind(Date.now(), id),
        DB.prepare(`UPDATE goals SET next_run_at = ? WHERE EXISTS (
          SELECT 1 FROM run_history r WHERE r.id = ? AND r.goal_id = goals.id AND r.status = 'completed'
            AND r.goal_revision = goals.revision AND r.scheduled_at = goals.next_run_at AND goals.status = 'active')`)
          .bind(next, id),
      ]);
    });
  }
}

export default {
  scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchDueDeadline(env.DB, env.DEADLINE_PROBE, event.scheduledTime, Date.now())
      .then(state => { if (state === 'retry') throw new Error('Local workflow dispatch did not resolve.'); }));
  },
  fetch() { return new Response(null, { status: 404 }); },
};
