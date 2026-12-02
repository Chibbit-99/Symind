import type { DeadlineWorkflow } from './scheduled-dispatch.ts';

export type SchedulerBinding = {
  CANVAS_SCHEDULE_ENABLED?: string;
  CANVAS_DEADLINES?: DeadlineWorkflow;
};

export function schedulerBinding(env: SchedulerBinding): DeadlineWorkflow | null {
  const workflow = env.CANVAS_DEADLINES;
  return env.CANVAS_SCHEDULE_ENABLED === '1' && workflow && typeof workflow.create === 'function' &&
    typeof workflow.get === 'function' ? workflow : null;
}
