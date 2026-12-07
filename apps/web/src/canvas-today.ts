import type { CanvasToday } from '../../../packages/shared/src/contracts.ts';

const path = '/api/owner/today/canvas';
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

export function wireCanvasToday() {
  const panel = document.getElementById('canvas-today');
  const status = document.getElementById('today-canvas-status');
  const metadata = document.getElementById('today-canvas-freshness');
  const list = document.getElementById('today-canvas-deadlines');
  const refresh = document.querySelector<HTMLButtonElement>('#today-canvas-refresh');
  if (!panel || !status || !metadata || !list || !refresh) return (_signedIn: boolean) => {};

  let signedIn = false;
  let active: AbortController | null = null;
  let hasDisplayedSync = false;
  const clearDisplay = () => {
    hasDisplayedSync = false;
    list.replaceChildren();
    metadata.textContent = '';
  };

  const draw = (snapshot: CanvasToday) => {
    const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: snapshot.timeZone });
    const last = snapshot.lastSuccess === null ? '' : `Last synced ${format.format(snapshot.lastSuccess)}.`;
    // This snapshot does not report deployment dispatch availability. Goals
    // knows whether the saved schedule can actually run automatically.
    const schedule = snapshot.nextCheckAt === null ? '' : 'See Goals for schedule and automatic-check status.';
    metadata.textContent = [last, schedule].filter(Boolean).join(' ');
    const unscheduled = snapshot.lastSuccess === null ?
      'No Canvas check is scheduled. Nothing has synced yet.' :
      'No Canvas check is scheduled. Showing the last successful snapshot.';
    const states: Record<CanvasToday['state'], string> = {
      disconnected: 'No Canvas feed connected. Add one in Connections.',
      waiting: snapshot.nextCheckAt === null ? unscheduled : 'No Canvas snapshot has synced yet.',
      current: snapshot.deadlines.length ? 'Deadlines from the last successful Canvas sync.' : 'No nearby Canvas deadlines in the latest sync.',
      failed: snapshot.lastSuccess === null ? 'The first Canvas check failed.' : 'The latest Canvas check failed. Showing the last successful snapshot.',
      capacity: snapshot.lastSuccess === null ? 'This Canvas feed exceeds the current sync limits. No snapshot was saved.' :
        'This Canvas feed exceeds the current sync limits. Showing the last successful snapshot.',
      overdue: snapshot.lastSuccess === null ? 'The saved Canvas schedule time has passed. Nothing has synced yet.' :
        'The saved Canvas schedule time has passed. Showing the last successful snapshot.',
      paused: unscheduled,
    };
    status.textContent = states[snapshot.state];
    list.replaceChildren(...snapshot.deadlines.map(entry => {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = entry.title;
      const due = document.createElement('time');
      due.dateTime = entry.due.value;
      due.textContent = entry.due.kind === 'date' ? dayFormat.format(Date.parse(entry.due.value)) :
        format.format(Date.parse(entry.due.value));
      item.append(title, document.createTextNode(' · Due '), due);
      if (entry.sourceUrl && URL.canParse(entry.sourceUrl) && new URL(entry.sourceUrl).protocol === 'https:') {
        const source = document.createElement('a');
        source.href = entry.sourceUrl;
        source.textContent = 'Open in Canvas';
        source.target = '_blank';
        source.rel = 'noopener noreferrer';
        item.append(document.createTextNode(' · '), source);
      }
      return item;
    }));
  };

  const load = async (clear = false) => {
    if (!signedIn) return;
    active?.abort();
    const task = new AbortController();
    active = task;
    if (clear) clearDisplay();
    refresh.disabled = true;
    status.textContent = 'Checking Canvas deadlines…';
    try {
      const response = await fetch(path, { cache: 'no-store', signal: task.signal });
      if (active !== task) return;
      if (response.status === 401) {
        clearDisplay();
        status.textContent = 'Your session has ended. Reload and sign in to see Canvas deadlines.';
        return;
      }
      if (!response.ok) throw new Error('Cannot load Canvas deadlines');
      const snapshot: CanvasToday = await response.json();
      if (active === task) {
        draw(snapshot);
        const lastSuccess = snapshot.lastSuccess;
        hasDisplayedSync = response.status === 200 && lastSuccess !== null &&
          Number.isSafeInteger(lastSuccess) && lastSuccess > 0;
      }
    } catch {
      if (active === task) status.textContent = list.childElementCount ?
        'Could not refresh Canvas deadlines. The list may be out of date.' : hasDisplayedSync ?
          'Could not refresh Canvas deadlines. The last successful sync had no nearby deadlines; that may have changed.' :
          'Could not load Canvas deadlines.';
    } finally {
      if (active === task) refresh.disabled = false;
    }
  };
  refresh.addEventListener('click', () => void load());
  document.addEventListener('symind-canvas-settings', () => void load(true));
  document.addEventListener('symind-goal-settings', () => void load());
  return (visible: boolean) => {
    active?.abort();
    active = null;
    signedIn = visible;
    panel.hidden = !visible;
    clearDisplay();
    status.textContent = '';
    if (visible) void load(true);
  };
}
