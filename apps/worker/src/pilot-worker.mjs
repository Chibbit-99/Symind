import { WorkflowEntrypoint } from 'cloudflare:workers';
import { canvasStep, pruneCanvasStep, runCanvasStep, scheduleCanvas } from './calendar-scheduler.ts';
import app from './index.ts';

export class CanvasDeadlines extends WorkflowEntrypoint {
  async run(event, step) {
    const state = await step.do('check Canvas deadlines', canvasStep, () => runCanvasStep(this.env, event.payload));
    if (state === 'completed') {
      await step.do('prune expired quiet Canvas summaries', canvasStep, () => pruneCanvasStep(this.env, event.payload));
    }
    return state;
  }
}

export default {
  fetch: app.fetch,
  scheduled(event, env, ctx) {
    ctx.waitUntil(scheduleCanvas(event, env));
  },
};
