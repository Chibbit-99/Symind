import { WorkflowEntrypoint } from 'cloudflare:workers';
import { canvasStep, runCanvasStep, scheduleCanvas } from './calendar-scheduler.ts';
import app from './index.ts';

export class CanvasDeadlines extends WorkflowEntrypoint {
  async run(event, step) {
    return step.do('check Canvas deadlines', canvasStep, () => runCanvasStep(this.env, event.payload));
  }
}

export default {
  fetch: app.fetch,
  scheduled(event, env, ctx) {
    ctx.waitUntil(scheduleCanvas(event, env));
  },
};
