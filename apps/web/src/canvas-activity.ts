import { canvasRunLabels } from '../../../packages/shared/src/contracts.ts';
import type { CanvasActivityEntry } from '../../../packages/shared/src/contracts.ts';

const refreshOutcomes = new Set<CanvasActivityEntry['outcome']>(['baseline', 'quiet', 'updated']);
const problemOutcomes = new Set<CanvasActivityEntry['outcome']>([
  'capacity', 'source_failed', 'dispatch_expired', 'workflow_failed',
]);

export function wireCanvasActivity(findVisibleCheckUpdate: (scheduledAt: number) => boolean) {
  const section = document.getElementById('activity');
  const refresh = document.querySelector<HTMLButtonElement>('#activity-refresh');
  const status = document.getElementById('activity-status');
  const items = document.getElementById('activity-items');
  const filter = document.querySelector<HTMLSelectElement>('#activity-filter');
  const dates = document.querySelector<HTMLSelectElement>('#activity-date-filter');
  const dateTools = document.getElementById('activity-date-tools');
  const results = document.getElementById('activity-filter-status');
  const summary = document.getElementById('activity-check-summary');
  const sample = document.getElementById('activity-check-sample');
  const outcomes = document.getElementById('activity-check-outcomes');
  const lastRefresh = document.getElementById('activity-check-refresh');
  const lastProblem = document.getElementById('activity-check-problem');
  const deskStatus = document.getElementById('desk-recent-checks-status');
  const deskItems = document.getElementById('desk-recent-checks-items');
  if (!section || !refresh || !status || !items || !filter || !dates || !dateTools || !results) {
    return { show: (_signedIn: boolean) => {}, findVisibleCheck: (_scheduledAt: number) => false };
  }
  const resetFilters = document.createElement('button');
  resetFilters.id = 'activity-reset-filters';
  resetFilters.type = 'button';
  resetFilters.textContent = 'Clear scheduled check filters';
  resetFilters.setAttribute('aria-controls', items.id);
  resetFilters.hidden = true;
  dateTools.after(resetFilters);
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const dayFormat = new Intl.DateTimeFormat('en', {
    timeZone: format.resolvedOptions().timeZone, calendar: 'iso8601', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const scheduledDay = (entry: CanvasActivityEntry) => {
    const parts = dayFormat.formatToParts(entry.scheduledAt);
    const value = (key: 'year' | 'month' | 'day') => parts.find(part => part.type === key)?.value ?? '';
    return `${value('year').padStart(4, '0')}-${value('month')}-${value('day')}`;
  };
  let signedIn = false;
  let pending: AbortController | undefined;
  let loaded: CanvasActivityEntry[] | null = null;
  let current = false;
  const paintedChecks = new Map<CanvasActivityEntry, HTMLElement>();

  const findVisibleCheck = (scheduledAt: number) => {
    if (!signedIn || !current || !loaded || pending || section.hidden || document.hidden) return false;
    // Identical display text or finish time is not evidence of this run.
    // Refuse duplicates even when the active filter happens to hide one.
    const matches = loaded.filter(entry => entry.scheduledAt === scheduledAt);
    const entry = matches.length === 1 ? matches[0] : undefined;
    if (entry?.outcome !== 'updated' || entry.finishedAt === null) return false;
    const row = paintedChecks.get(entry);
    const label = row?.querySelector('strong');
    if (!row || !label || !items.contains(row) || label.closest('[hidden], [inert]') ||
        !label.getClientRects().length) return false;
    location.hash = section.id;
    label.tabIndex = -1;
    label.focus();
    return true;
  };

  const renderTime = (ms: number, prefix: string) => {
    const time = document.createElement('time');
    time.dateTime = new Date(ms).toISOString();
    time.textContent = prefix + format.format(ms);
    return time;
  };

  const checkRow = (entry: CanvasActivityEntry) => {
    const item = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = canvasRunLabels[entry.outcome];
    item.append(title, renderTime(entry.scheduledAt, 'Scheduled: '));
    return item;
  };

  const drawDesk = (message: string, entries: CanvasActivityEntry[] = []) => {
    if (deskStatus) deskStatus.textContent = message;
    deskItems?.replaceChildren(...entries.slice(0, 2).map(checkRow));
  };

  const drawSummary = (state: 'loading' | 'loaded' | 'failed' | 'cleared') => {
    if (!summary || !sample || !outcomes || !lastRefresh || !lastProblem) return;
    summary.hidden = state === 'cleared';
    sample.replaceChildren();
    outcomes.textContent = '';
    outcomes.hidden = true;
    lastRefresh.replaceChildren();
    lastRefresh.hidden = true;
    lastProblem.replaceChildren();
    lastProblem.hidden = true;
    if (state === 'cleared') return;
    if (loaded === null) {
      sample.textContent = state === 'failed' ? 'Check history is unavailable.' : 'Loading recorded checks…';
      return;
    }
    const first = loaded.at(-1);
    const latest = loaded[0];
    const freshness = state === 'failed' ? ' Could not refresh; this is the last loaded sample.' :
      state === 'loading' ? ' Refreshing; this is the last loaded sample.' : '';
    if (!first || !latest) {
      sample.textContent = `Last loaded sample: no scheduled Canvas checks.${freshness}`;
      return;
    }
    const count = loaded.length;
    sample.append(`Last loaded sample: ${count} scheduled ${count === 1 ? 'check' : 'checks'}. `,
      renderTime(first.scheduledAt, count === 1 ? 'Scheduled: ' : 'Oldest scheduled: '));
    if (count > 1) sample.append('. ', renderTime(latest.scheduledAt, 'Newest scheduled: '));
    sample.append(`.${freshness}`);

    // Count bounded records, not attempts, service calls, or quota. The
    // existing Activity filter only controls the rows, not this sample.
    const counts = new Map<CanvasActivityEntry['outcome'], number>();
    for (const { outcome } of loaded) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
    outcomes.textContent = [...counts].map(([outcome, total]) => `${canvasRunLabels[outcome]}: ${total}`).join(' · ');
    outcomes.hidden = false;
    const paintCheck = (target: HTMLElement, label: string, entry: CanvasActivityEntry | undefined) => {
      if (!entry) return;
      target.append(`${label}: ${canvasRunLabels[entry.outcome]}. `, renderTime(entry.scheduledAt, 'Scheduled: '), '.');
      target.hidden = false;
    };
    // Records are ordered by scheduled occurrence, not finish time. A generic
    // completed row does not prove that a Canvas refresh was recorded.
    paintCheck(lastRefresh, 'Latest scheduled check that refreshed Canvas',
      loaded.find(entry => entry.finishedAt !== null && refreshOutcomes.has(entry.outcome)));
    paintCheck(lastProblem, 'Latest scheduled check with a problem',
      loaded.find(entry => problemOutcomes.has(entry.outcome)));
  };

  const drawDateOptions = (selected: string) => {
    const days = new Set(loaded?.map(scheduledDay));
    // Keep an explicit selection as the bounded sample rolls forward.
    if (selected) days.add(selected);
    dates.replaceChildren(new Option('All dates', ''), ...Array.from(days, day => new Option(day, day)));
    dates.value = selected;
    dateTools.hidden = dates.disabled = days.size === 0;
  };

  const draw = () => {
    if (!signedIn || section.hidden || loaded === null) return;
    const selectedDay = dates.value;
    resetFilters.hidden = !selectedDay && filter.value === 'all';
    const scoped = selectedDay ? loaded.filter(entry => scheduledDay(entry) === selectedDay) : loaded;
    const entries = filter.value === 'updated' ? scoped.filter(entry => entry.outcome === 'updated') :
      filter.value === 'problems' ? scoped.filter(entry => problemOutcomes.has(entry.outcome)) : scoped;
    paintedChecks.clear();
    items.replaceChildren(...entries.map(entry => {
      const item = checkRow(entry);
      paintedChecks.set(entry, item);
      if (entry.finishedAt !== null) {
        item.append(renderTime(entry.finishedAt, 'Finished: '));
        if (entry.outcome === 'updated') {
          const findUpdate = document.createElement('button');
          findUpdate.type = 'button';
          findUpdate.textContent = 'Find update in Inbox';
          findUpdate.setAttribute('aria-label', 'Find update in Inbox for the Canvas check scheduled ' +
            format.format(entry.scheduledAt));
          const feedback = document.createElement('p');
          feedback.setAttribute('role', 'status');
          feedback.hidden = true;
          findUpdate.addEventListener('click', event => {
            if (!event.isTrusted || !signedIn || document.hidden || paintedChecks.get(entry) !== item ||
                !items.contains(item) || findUpdate.closest('[hidden], [inert]') ||
                !findUpdate.getClientRects().length) return;
            const uniqueCheck = current && !pending &&
              loaded?.filter(check => check.scheduledAt === entry.scheduledAt).length === 1;
            const found = uniqueCheck && findVisibleCheckUpdate(entry.scheduledAt);
            feedback.hidden = found;
            feedback.textContent = found ? '' :
              'No unique visible update in the loaded Inbox for this check. Inbox filters were not changed.';
          });
          item.append(findUpdate, feedback);
        }
      }
      return item;
    }));
    results.textContent = selectedDay ? entries.length ?
      `Showing ${entries.length} of ${loaded.length} last-loaded checks scheduled on ${selectedDay}.` :
      `No matching last-loaded checks scheduled on ${selectedDay}.` :
      !loaded.length ? 'No calendar checks yet.' :
      entries.length ? `Showing ${entries.length} of ${loaded.length} last-loaded checks.` :
      `No matching checks. Last loaded: ${loaded.length}.`;
  };

  const clear = () => {
    loaded = null;
    current = false;
    paintedChecks.clear();
    drawDateOptions('');
    filter.value = 'all';
    filter.disabled = true;
    resetFilters.hidden = true;
    results.textContent = '';
    items.replaceChildren();
    drawDesk('');
    drawSummary('cleared');
  };

  const load = async () => {
    if (!signedIn) return;
    pending?.abort();
    const task = new AbortController();
    pending = task;
    current = false;
    refresh.disabled = true;
    status.textContent = 'Loading calendar checks…';
    drawSummary('loading');
    if (loaded === null) drawDesk('Loading recent Canvas checks…');
    try {
      const response = await fetch('/api/owner/activity', { cache: 'no-store', signal: task.signal });
      if (task.signal.aborted) return;
      if (response.status === 401) {
        clear();
        status.textContent = 'Sign in again to see calendar checks.';
        drawDesk('Sign in again to see recent Canvas checks.');
        return;
      }
      if (!response.ok) throw new Error('Activity unavailable');
      const { entries }: { entries: CanvasActivityEntry[] } = await response.json();
      if (task.signal.aborted) return;
      const bounded = entries.slice(0, 20);
      const isTime = (value: number) => Number.isFinite(value) && Math.abs(value) <= 8.64e15;
      if (bounded.some(entry => !Object.hasOwn(canvasRunLabels, entry.outcome) || !isTime(entry.scheduledAt) ||
        (entry.finishedAt !== null && !isTime(entry.finishedAt)))) throw new Error('Activity unavailable');
      loaded = bounded;
      status.textContent = '';
      filter.disabled = false;
      drawDateOptions(dates.value);
      draw();
      drawSummary('loaded');
      drawDesk(loaded.length ? '' : 'No scheduled Canvas checks yet.', loaded);
      current = true;
    } catch {
      if (!task.signal.aborted) {
        drawSummary('failed');
        status.textContent = loaded === null ?
          'Could not load calendar checks. Try refreshing.' :
          'Could not refresh calendar checks. The last loaded results are still shown.';
        if (loaded === null) drawDesk('Could not load recent Canvas checks.');
        else drawDesk(loaded.length ? 'Could not refresh. Showing the last loaded checks.' :
          'Could not refresh. The last loaded history was empty.', loaded);
      }
    } finally {
      if (pending === task) {
        pending = undefined;
        refresh.disabled = false;
      }
    }
  };

  filter.addEventListener('change', draw);
  dates.addEventListener('change', draw);
  resetFilters.addEventListener('click', () => {
    if (!signedIn || loaded === null || document.hidden || resetFilters.closest('[hidden], [inert]') ||
        !section.contains(resetFilters)) return;
    filter.value = 'all';
    drawDateOptions('');
    // Return focus to the filter before draw hides the reset control.
    filter.focus();
    draw();
  });
  refresh.addEventListener('click', () => { void load(); });
  const show = (enabled: boolean) => {
    signedIn = enabled;
    section.hidden = !enabled;
    if (enabled) void load();
    else {
      pending?.abort();
      pending = undefined;
      refresh.disabled = false;
      status.textContent = '';
      clear();
    }
  };
  return { show, findVisibleCheck };
}
