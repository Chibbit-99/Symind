import { WorkflowEntrypoint } from 'cloudflare:workers';
import { canvasStep, pruneCanvasStep, runCanvasStep, scheduleCanvas } from './calendar-scheduler.ts';
import app from './index.ts';
import { rehearsalEnv, rehearsalWindow, syntheticTransport } from './synthetic-calendar.ts';

export class SyntheticCanvasDeadlines extends WorkflowEntrypoint {
  async run(event, step) {
    const state = await step.do('check synthetic Canvas deadlines', canvasStep, async () => {
      const window = rehearsalWindow(this.env.SYMIND_SYNTHETIC_SWITCH_AT);
      const match = /^canvas-school-day-(\d{1,15})$/.exec(event.payload?.id);
      const planned = Number(match?.[1]);
      if (!window || !match || planned < window.startsAt || planned >= window.endsAt) return 'disabled';
      return runCanvasStep(rehearsalEnv(this.env, Date.now()), event.payload,
        { transport: syntheticTransport(window.switchAt, planned) });
    });
    if (state === 'completed') {
      await step.do('prune expired quiet Canvas summaries', canvasStep,
        () => pruneCanvasStep(rehearsalEnv(this.env, Date.now()), event.payload));
    }
    return state;
  }
}

export default {
  async fetch(request, env) {
    const response = await app.fetch(request, rehearsalEnv(env, Date.now()));
    const marked = new Response(response.body, response);
    marked.headers.set('X-Symind-Mode', 'synthetic-rehearsal');
    return marked;
  },
  scheduled(event, env, ctx) {
    const now = Date.now();
    const window = rehearsalWindow(env.SYMIND_SYNTHETIC_SWITCH_AT);
    if (window && event.scheduledTime >= window.startsAt && event.scheduledTime < window.endsAt) {
      ctx.waitUntil(scheduleCanvas(event, rehearsalEnv(env, now), now));
    }
  },
};
