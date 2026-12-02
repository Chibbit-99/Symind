import { ownerRoute } from '../apps/worker/src/auth.ts';
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { runCanvasOccurrence } from '../apps/worker/src/canvas-run.ts';
import { dispatchDueDeadline } from '../apps/worker/src/scheduled-dispatch.ts';
import baseline from './fixtures/canvas-baseline.ics';
import moved from './fixtures/canvas-moved.ics';

const friday = 1804855500000;
const oversizedAt = Date.parse('2027-03-17T11:45:00Z');
const origin = 'https://symind-fixture.instructure.com';
const url = `${origin}/feeds/calendars/synthetic-only_123456.ics`;

export class SchedulerProbe extends WorkflowEntrypoint {
  async run(event, step) {
    // Isolated local fixture: use the real parser and transaction with an injected
    // clock and connector transport. Never use network or reuse this test configuration remotely.
    await step.do('check synthetic Canvas deadlines', async () => {
      const { DB } = this.env;
      const { id } = event.payload;
      const planned = Number(id.split('-').at(-1));
      let sample = (planned === friday ? baseline : moved)
        .replaceAll('https://school.example.test', origin)
        .replaceAll('20270129', '20270312')
        .replaceAll('20270202', '20270317')
        .replaceAll('20270208', '20270319')
        .replaceAll('month=01', 'month=03')
        .replaceAll('month=02', 'month=03');
      if (planned === oversizedAt) {
        const extras = Array.from({ length: 49 }, (_, i) =>
          `BEGIN:VEVENT\r\nUID:extra-${i}\r\nDTSTART;VALUE=DATE:20270317\r\nEND:VEVENT`);
        sample = sample.replace('END:VCALENDAR', [...extras, 'END:VCALENDAR'].join('\r\n'));
      }
      const state = await runCanvasOccurrence(DB, this.env, id, {
        clock: () => planned + 50,
        transport: async destination => {
          if (destination !== url) throw new Error('Unexpected fixture destination');
          return new Response(sample, { headers: { 'Content-Type': 'text/calendar' } });
        },
      });
      if (state === 'busy' || (state === 'failed' && planned !== oversizedAt)) throw new Error('Synthetic Canvas step did not complete.');
      return state;
    });
  }
}

export default {
  scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchDueDeadline(env.DB, env.DEADLINE_PROBE, event.scheduledTime, event.scheduledTime + 10)
      .then(state => { if (state === 'retry') throw new Error('Local workflow dispatch did not resolve.'); }));
  },
  fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/owner/')) return new Response(null, { status: 404 });
    // Isolated recorded schedule, no time override in the real Worker.
    const now = Number(request.headers.get('X-Symind-Fixture-Time'));
    return ownerRoute(request, env, url, Number.isSafeInteger(now) && now > 0 ? now : friday + 100);
  },
};
