import { canvasRunLabels } from '../../../packages/shared/src/contracts.ts';
import type { CanvasActivityEntry } from '../../../packages/shared/src/contracts.ts';

export function wireCanvasActivity() {
  const section = document.getElementById('activity');
  const refresh = document.querySelector<HTMLButtonElement>('#activity-refresh');
  const status = document.getElementById('activity-status');
  const items = document.getElementById('activity-items');
  if (!section || !refresh || !status || !items) return (_signedIn: boolean) => {};
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let signedIn = false;
  let pending: AbortController | undefined;

  const renderTime = (ms: number, prefix: string) => {
    const time = document.createElement('time');
    time.dateTime = new Date(ms).toISOString();
    time.textContent = prefix + format.format(ms);
    return time;
  };

  const load = async () => {
    if (!signedIn) return;
    pending?.abort();
    const task = new AbortController();
    pending = task;
    refresh.disabled = true;
    status.textContent = 'Loading calendar checks…';
    try {
      const response = await fetch('/api/owner/activity', { cache: 'no-store', signal: task.signal });
      if (task.signal.aborted) return;
      if (response.status === 401) {
        items.replaceChildren();
        status.textContent = 'Sign in again to see calendar checks.';
        return;
      }
      if (!response.ok) throw new Error('Activity unavailable');
      const { entries }: { entries: CanvasActivityEntry[] } = await response.json();
      if (task.signal.aborted) return;
      items.replaceChildren(...entries.map(entry => {
        const item = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = canvasRunLabels[entry.outcome];
        item.append(title, renderTime(entry.scheduledAt, 'Scheduled: '));
        if (entry.finishedAt !== null) item.append(renderTime(entry.finishedAt, 'Finished: '));
        return item;
      }));
      status.textContent = entries.length ? '' : 'No calendar checks yet.';
    } catch {
      if (!task.signal.aborted) status.textContent = 'Could not load calendar checks. Try refreshing.';
    } finally {
      if (pending === task) {
        pending = undefined;
        refresh.disabled = false;
      }
    }
  };

  refresh.addEventListener('click', () => { void load(); });
  return (enabled: boolean) => {
    signedIn = enabled;
    section.hidden = !enabled;
    if (enabled) void load();
    else {
      pending?.abort();
      pending = undefined;
      refresh.disabled = false;
      status.textContent = '';
      items.replaceChildren();
    }
  };
}
