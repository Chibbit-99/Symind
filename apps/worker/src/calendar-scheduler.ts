import { pruneCanvasQuietHistory } from './canvas-retention.ts';
import { runCanvasOccurrence } from './canvas-run.ts';
import type { CanvasEnv } from './canvas-config.ts';
import { dispatchDueDeadline } from './scheduled-dispatch.ts';
import { schedulerBinding } from './scheduler-gate.ts';

export const canvasCron = '*/15 * * * *';
// Retry after the 90-second application lease can be reclaimed. Do not
// mark a still-held occurrence as successfully completed by the platform.
export const canvasStep = {
  retries: { limit: 2, delay: '100 seconds', backoff: 'constant' as const },
  timeout: '30 seconds',
};

export async function scheduleCanvas(event: { cron: string; scheduledTime: number }, env: CanvasEnv, now = Date.now()) {
  const workflow = schedulerBinding(env);
  if (!env.DB || !workflow || event.cron !== canvasCron) return 'disabled';
  const state = await dispatchDueDeadline(env.DB, workflow, event.scheduledTime, Math.max(now, event.scheduledTime));
  if (state === 'retry') throw new Error('Canvas schedule dispatch can be retried on the next tick.');
  return state;
}

export async function runCanvasStep(env: CanvasEnv, payload: unknown,
  options?: Parameters<typeof runCanvasOccurrence>[3]) {
  if (!env.DB || !schedulerBinding(env)) return 'disabled';
  if (!payload || typeof payload !== 'object' || !('id' in payload) || typeof payload.id !== 'string') return 'not_current';
  try {
    const state = await runCanvasOccurrence(env.DB, env, payload.id, options);
    if (state !== 'busy') return state;
  } catch {
    // Keep exception messages from provider transport or storage out of Workflow history.
  }
  throw new Error('Canvas deadline check did not acquire or complete its run; retry safely.');
}

export async function pruneCanvasStep(env: CanvasEnv, payload: unknown) {
  if (!env.DB || !schedulerBinding(env) || !payload || typeof payload !== 'object' || !('id' in payload)) return 0;
  try { return await pruneCanvasQuietHistory(env.DB, payload.id, Date.now()); }
  catch { throw new Error('Canvas quiet activity cleanup can be retried.'); }
}
