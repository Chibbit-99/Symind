import { ownerRoute } from '../apps/worker/src/auth.ts';
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { canvasStep, runCanvasStep, scheduleCanvas } from '../apps/worker/src/calendar-scheduler.ts';
import pilot from '../apps/worker/src/pilot-worker.mjs';
import baseline from './fixtures/canvas-baseline.ics';
import moved from './fixtures/canvas-moved.ics';

const friday = 1804855500000;
const oversizedAt = Date.parse('2027-03-17T11:45:00Z');
const addAt = Date.parse('2027-03-19T11:45:00Z');
const origin = 'https://symind-fixture.instructure.com';
const url = `${origin}/feeds/calendars/synthetic-only_123456.ics`;

export class SchedulerProbe extends WorkflowEntrypoint {
  async run(event, step) {
    // Isolated local fixture: use the real parser and transaction with an injected
    // clock and connector transport. Never use network or reuse this test configuration remotely.
    return step.do('check synthetic Canvas deadlines', canvasStep, async () => {
      const { id } = event.payload;
      const planned = Number(id.split('-').at(-1));
      let sample = (planned === friday ? baseline : moved)
        .replaceAll('https://school.example.test', origin)
        .replaceAll('20270129', '20270312')
        .replaceAll('20270202', '20270317')
        .replaceAll('20270208', '20270319')
        .replaceAll('month=01', 'month=03')
        .replaceAll('month=02', 'month=03');
      const assignment = (id, due, title) => [
        'BEGIN:VEVENT', `UID:event-assignment-${id}`, `DTSTART;VALUE=DATE:${due}`,
        `SUMMARY:${title}`, `URL:${origin}/calendar#assignment_${id}`, 'END:VEVENT',
      ].join('\r\n');
      const farMoved = assignment(44, planned >= addAt ? '20270323' : '20270620', 'Known beyond the window');
      const farUnchanged = assignment(46, '20270503', 'Unchanged enters the window');
      const news = planned >= addAt ? [assignment(45, '20270322', 'New synthetic project')] : [];
      sample = sample.replace('END:VCALENDAR', [farMoved, farUnchanged, ...news, 'END:VCALENDAR'].join('\r\n'));
      if (planned === oversizedAt) {
        const extras = Array.from({ length: 49 }, (_, i) =>
          `BEGIN:VEVENT\r\nUID:extra-${i}\r\nDTSTART;VALUE=DATE:20270317\r\nEND:VEVENT`);
        sample = sample.replace('END:VCALENDAR', [...extras, 'END:VCALENDAR'].join('\r\n'));
      }
      const attempt = await this.env.DB.prepare('SELECT created_at FROM run_history WHERE id = ?').bind(id).first();
      const observed = Math.max(planned, attempt?.created_at ?? planned) + 50;
      const state = await runCanvasStep(this.env, { id }, {
        clock: () => observed,
        transport: async destination => {
          if (destination !== url) throw new Error('Unexpected fixture destination');
          return new Response(sample, { headers: { 'Content-Type': 'text/calendar' } });
        },
      });
      return state;
    });
  }
}

export default {
  scheduled(event, env, ctx) {
    ctx.waitUntil(scheduleCanvas(event, env, event.scheduledTime + 10));
  },
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/health') return pilot.fetch(request, env);
    if (!url.pathname.startsWith('/api/owner/')) return new Response(null, { status: 404 });
    // Isolated recorded schedule, no time override in the real Worker.
    const now = Number(request.headers.get('X-Symind-Fixture-Time'));
    return ownerRoute(request, env, url, Number.isSafeInteger(now) && now > 0 ? now : friday + 100);
  },
};
