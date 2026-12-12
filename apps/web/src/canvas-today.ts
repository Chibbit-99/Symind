import type { CanvasToday } from '../../../packages/shared/src/contracts.ts';
import type { PrepareCalendarDeadline, PrepareCanvasStudyBlock } from './planner.ts';
import { canvasWeekCandidates } from './study-slot.ts';
import type { CanvasStudyPreview, CanvasWeekPreview, ReviewedCalendarExclusion } from './study-slot.ts';
import { isLocalDay, localDay } from './planner-store.ts';

const path = '/api/owner/today/canvas';
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

// Canvas stores the exact UTC instant. Use the same review zone as Today
// displays; never treat the UTC date or the browser time zone as the goal date.
export function canvasTimedDraftDate(instant: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(instant)) return null;
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) return null;
  const canonical = new Date(ms).toISOString();
  if (instant !== canonical && instant !== canonical.replace(/\.000Z$/, 'Z')) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(ms);
    const value = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value ?? '').join('-');
    return isLocalDay(value) ? value : null;
  } catch {
    return null;
  }
}

export function wireCanvasToday(prepareDraft: PrepareCalendarDeadline, findVisibleUpdate: (sourceHref: string) => boolean,
  previewStudyTime: (due: string | number, now: Date) => CanvasStudyPreview, prepareStudyBlock: PrepareCanvasStudyBlock,
  previewStudyWeek: (deadlines: CanvasToday['deadlines'], now: Date,
    exclusions?: readonly ReviewedCalendarExclusion[]) => CanvasWeekPreview,
  currentCalendarExclusions: (now: Date) => readonly ReviewedCalendarExclusion[]) {
  const panel = document.getElementById('canvas-today');
  const status = document.getElementById('today-canvas-status');
  const metadata = document.getElementById('today-canvas-freshness');
  const links = document.getElementById('today-canvas-links');
  const list = document.getElementById('today-canvas-deadlines');
  const refresh = document.querySelector<HTMLButtonElement>('#today-canvas-refresh');
  if (!panel || !status || !metadata || !links || !list || !refresh) {
    return { show: (_signedIn: boolean) => {}, findVisibleDeadline: (_sourceHref: string) => false };
  }

  let signedIn = false;
  let active: AbortController | null = null;
  let hasDisplayedSync = false;
  let reviewableSnapshot: CanvasToday | null = null;
  const sourceHrefByRow = new WeakMap<Element, string>();
  let studyFeedback: HTMLElement | null = null;
  let studyCopy: { button: HTMLButtonElement; status: HTMLElement } | null = null;
  let studyDay = '';
  let previewExpiresAt = Infinity;
  let previewTimer: number | undefined;
  const clearStudyPreview = () => {
    if (studyFeedback) studyFeedback.textContent = '';
    studyFeedback = null;
    studyCopy?.button.remove();
    studyCopy?.status.remove();
    studyCopy = null;
    studyDay = '';
    previewExpiresAt = Infinity;
    window.clearTimeout(previewTimer);
    previewTimer = undefined;
  };
  const week = document.createElement('section');
  week.setAttribute('aria-label', 'Canvas study week preview');
  week.hidden = true;
  const weekButton = document.createElement('button');
  weekButton.type = 'button';
  weekButton.textContent = 'Preview Canvas study week';
  const calendarWeekButton = document.createElement('button');
  calendarWeekButton.type = 'button';
  calendarWeekButton.textContent = 'Preview with calendar time';
  calendarWeekButton.hidden = true;
  const weekActions = document.createElement('div');
  weekActions.className = 'draft-controls';
  weekActions.append(weekButton, calendarWeekButton);
  const weekStatus = document.createElement('p');
  weekStatus.setAttribute('role', 'status');
  const weekRows = document.createElement('ol');
  weekRows.setAttribute('aria-label', 'Canvas weekly study suggestions');
  weekRows.hidden = true;
  week.append(weekActions, weekStatus, weekRows);
  list.after(week);
  let weekClock: { started: number; expires: number; day: string; zone: string } | null = null;
  let weekTrigger = weekButton;
  let weekExclusions: readonly ReviewedCalendarExclusion[] | null = null;
  const syncCalendarWeekControl = (now = new Date()) => {
    const hidden = week.hidden || document.hidden || !currentCalendarExclusions(now).length;
    const returnFocus = hidden && document.activeElement === calendarWeekButton && !week.hidden && !document.hidden;
    calendarWeekButton.hidden = hidden;
    if (returnFocus) weekButton.focus();
  };
  let weekTimer: number | undefined;
  const clearWeekPreview = () => {
    const returnFocus = !week.hidden && !document.hidden && weekRows.contains(document.activeElement);
    weekRows.replaceChildren();
    weekRows.hidden = true;
    weekStatus.textContent = '';
    weekClock = null;
    weekExclusions = null;
    window.clearTimeout(weekTimer);
    weekTimer = undefined;
    const trigger = weekTrigger.hidden ? weekButton : weekTrigger;
    weekTrigger = weekButton;
    if (returnFocus) trigger.focus();
  };
  const resetWeekPreview = () => {
    week.hidden = true;
    clearWeekPreview();
  };
  const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
  const expireWeekPreview = (now = new Date()) => {
    if (!weekClock || (now.getTime() >= weekClock.started && now.getTime() < weekClock.expires &&
        localDay(now) === weekClock.day && localZone() === weekClock.zone &&
        (!weekExclusions || currentCalendarExclusions(now) === weekExclusions))) return false;
    syncCalendarWeekControl(now);
    clearWeekPreview();
    return true;
  };
  const watchWeekClock = () => {
    const now = new Date();
    if (expireWeekPreview(now) || !weekClock) return;
    // Recheck the wall clock even when a clock adjustment does not move timers.
    weekTimer = window.setTimeout(watchWeekClock, Math.min(60_000, weekClock.expires - now.getTime()));
  };
  const guardWeekSource = (event: MouseEvent) => {
    if (expireWeekPreview()) event.preventDefault();
  };
  weekRows.addEventListener('click', guardWeekSource);
  weekRows.addEventListener('auxclick', guardWeekSource);
  const reviewWeek = (event: MouseEvent, control: HTMLButtonElement) => {
    const snapshot = reviewableSnapshot;
    if (!event.isTrusted || !snapshot || !signedIn || document.hidden || !panel.contains(control) ||
        control.closest('[hidden], [inert]')) return;
    const now = new Date();
    const exclusions = control === calendarWeekButton ? currentCalendarExclusions(now) : null;
    if (control === calendarWeekButton && !exclusions?.length) {
      clearWeekPreview();
      syncCalendarWeekControl(now);
      return;
    }
    clearWeekPreview();
    weekTrigger = control;
    weekExclusions = exclusions;
    const plan = previewStudyWeek(snapshot.deadlines, now, exclusions ?? undefined);
    if (plan.kind !== 'plan') {
      weekStatus.textContent = plan.kind === 'insufficient' ? 'At least two distinct upcoming Canvas deadlines with source links are needed.' :
        'Load saved study hours and manual blocks in this tab first.';
      return;
    }
    weekRows.replaceChildren(...plan.rows.map(({ candidate, slot }) => {
      const row = document.createElement('li');
      const source = document.createElement('a');
      source.href = candidate.href;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      source.textContent = 'Open source';
      const timed = candidate.cutoff !== null;
      const due = timed ? `${candidate.dueValue} (UTC)` : candidate.dueDate;
      source.setAttribute('aria-label', `Open Canvas source: ${candidate.title} · Due ${due}`);
      const time = slot ? `${slot.day} · ${slot.start}–${slot.end} local time` :
        `No 25-minute slot before its due ${timed ? 'time' : 'date'}`;
      row.append(`${candidate.title} · Due ${due} · ${time}. `, source);
      return row;
    }));
    weekRows.hidden = false;
    const fitted = plan.rows.filter(row => row.slot !== null).length;
    const calendarScope = exclusions
      ? `Avoids ${exclusions.length === 1 ? 'one selected unsaved calendar time' : 'two selected unsaved calendar times'} ` +
        'from this tab only. This is not complete calendar availability.'
      : 'Other calendars are not checked.';
    weekStatus.textContent = `${fitted} of ${plan.rows.length} Canvas deadlines fit. ` +
      'Uses last-loaded saved study hours and manual blocks for today and the next six local dates. ' +
      'At most the five earliest eligible deadlines are included. Timed due dates are shown in UTC. ' +
      `${calendarScope} Nothing was saved.`;
    weekClock = { started: now.getTime(), expires: plan.expiresAt, day: localDay(now), zone: localZone() };
    watchWeekClock();
  };
  weekButton.addEventListener('click', event => reviewWeek(event, weekButton));
  calendarWeekButton.addEventListener('click', event => reviewWeek(event, calendarWeekButton));
  document.addEventListener('symind-canvas-week-calendar', () => {
    syncCalendarWeekControl();
    if (weekTrigger === calendarWeekButton) clearWeekPreview();
  });
  const clearLocalPreviews = () => {
    clearStudyPreview();
    clearWeekPreview();
  };
  document.addEventListener('symind-local-study-inputs', clearLocalPreviews);
  document.addEventListener('visibilitychange', () => {
    syncCalendarWeekControl();
    clearLocalPreviews();
  });
  window.addEventListener('pagehide', clearLocalPreviews);
  window.addEventListener('hashchange', clearWeekPreview);
  window.addEventListener('focus', () => expireWeekPreview());
  document.addEventListener('focusin', () => {
    const now = new Date();
    if (studyDay && (studyDay !== localDay(now) || now.getTime() >= previewExpiresAt)) clearStudyPreview();
    expireWeekPreview(now);
  });
  const findVisibleDeadline = (sourceHref: string) => {
    if (!signedIn || panel.hidden || document.hidden || !reviewableSnapshot) return false;
    const linked = Array.from(list.children).filter(row => sourceHrefByRow.get(row) === sourceHref);
    const heading = linked.length === 1 ? linked[0]?.querySelector<HTMLElement>('strong') : null;
    if (!heading || heading.closest('[hidden], [inert]') || !heading.getClientRects().length) return false;
    location.hash = panel.id;
    heading.tabIndex = -1;
    heading.focus();
    return document.activeElement === heading;
  };
  let timedReview: { region: HTMLElement; trigger: HTMLButtonElement } | null = null;
  const closeTimedReview = (restore = false) => {
    if (!timedReview) return;
    const { trigger, region } = timedReview;
    timedReview = null;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    region.remove();
    if (restore && list.contains(trigger)) trigger.focus();
  };
  const invalidateDraftActions = () => {
    resetWeekPreview();
    clearStudyPreview();
    closeTimedReview();
    reviewableSnapshot = null;
    for (const button of list.querySelectorAll<HTMLButtonElement>('[data-canvas-draft], [data-canvas-inbox], [data-canvas-study-preview]')) button.disabled = true;
    for (const receipt of list.querySelectorAll('[data-canvas-draft-status], [data-canvas-inbox-status]')) receipt.textContent = '';
  };
  const showLinks = (visible: boolean) => {
    const handoff = !visible && signedIn && !panel.hidden && links.contains(document.activeElement);
    links.hidden = !visible;
    if (handoff) panel.focus();
  };
  links.addEventListener('click', event => {
    if (!signedIn || panel.hidden || links.hidden) event.preventDefault();
  });
  const clearDisplay = () => {
    resetWeekPreview();
    clearStudyPreview();
    showLinks(false);
    closeTimedReview();
    reviewableSnapshot = null;
    hasDisplayedSync = false;
    list.replaceChildren();
    metadata.textContent = '';
  };

  const draw = (snapshot: CanvasToday) => {
    const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: snapshot.timeZone });
    const schedules: Record<CanvasToday['schedule'], string> = {
      unscheduled: 'No next Canvas check is scheduled.',
      paused: 'Canvas schedule paused. No new automatic checks will start.',
      held: 'Canvas schedule saved. Automatic checks are disabled here.',
      armed: 'See Goals for the planned check and Activity for actual results.',
    };
    metadata.replaceChildren();
    if (snapshot.lastSuccess !== null) {
      const last = document.createElement('time');
      last.dateTime = new Date(snapshot.lastSuccess).toISOString();
      last.textContent = format.format(snapshot.lastSuccess);
      metadata.append('Last synced ', last, '.');
    }
    if (snapshot.state !== 'disconnected' && Object.hasOwn(schedules, snapshot.schedule)) {
      metadata.append(metadata.hasChildNodes() ? ' ' : '', schedules[snapshot.schedule]);
    }
    const unscheduled = snapshot.lastSuccess === null ?
      'Nothing has synced yet.' :
      'Showing the last successful snapshot.';
    const states: Record<CanvasToday['state'], string> = {
      disconnected: 'No Canvas feed connected. Add one in Connections.',
      waiting: snapshot.nextCheckAt === null ? unscheduled : 'No Canvas snapshot has synced yet.',
      current: snapshot.deadlines.length ? 'Deadlines from the last successful Canvas sync.' : 'No nearby Canvas deadlines in the latest sync.',
      failed: snapshot.lastSuccess === null ? 'The first Canvas check failed.' : 'The latest Canvas check failed. Showing the last successful snapshot.',
      source_limited: snapshot.lastSuccess === null ? 'Canvas limited the latest check. No snapshot has synced yet.' :
        'Canvas limited the latest check. Showing the last successful snapshot.',
      capacity: snapshot.lastSuccess === null ? 'This Canvas feed exceeds the current sync limits. No snapshot was saved.' :
        'This Canvas feed exceeds the current sync limits. Showing the last successful snapshot.',
      overdue: snapshot.lastSuccess === null ? 'The saved Canvas schedule time has passed. Nothing has synced yet.' :
        'The saved Canvas schedule time has passed. Showing the last successful snapshot.',
      paused: unscheduled,
    };
    status.textContent = states[snapshot.state];
    const checkedAt = snapshot.lastSuccess;
    reviewableSnapshot = snapshot.state === 'current' && checkedAt !== null &&
      Number.isSafeInteger(checkedAt) && checkedAt > 0 ? snapshot : null;
    week.hidden = !reviewableSnapshot || canvasWeekCandidates(snapshot.deadlines, new Date()).length < 2;
    syncCalendarWeekControl();
    list.replaceChildren(...snapshot.deadlines.map(entry => {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = entry.title;
      const due = document.createElement('time');
      due.dateTime = entry.due.value;
      due.textContent = entry.due.kind === 'date' ? dayFormat.format(Date.parse(entry.due.value)) :
        format.format(Date.parse(entry.due.value));
      item.append(title, document.createTextNode(' · Due '), due);
      let sourceHref: string | undefined;
      if (entry.sourceUrl && URL.canParse(entry.sourceUrl) && new URL(entry.sourceUrl).protocol === 'https:') {
        const source = document.createElement('a');
        source.href = entry.sourceUrl;
        sourceHref = source.href;
        sourceHrefByRow.set(item, sourceHref);
        source.textContent = 'Open in Canvas';
        source.target = '_blank';
        source.rel = 'noopener noreferrer';
        item.append(document.createTextNode(' · '), source);
      }
      const timed = entry.due.kind === 'instant';
      const date = reviewableSnapshot && entry.title.trim() && entry.title.length <= 160
        ? timed ? canvasTimedDraftDate(entry.due.value, snapshot.timeZone) : entry.due.value : null;
      if (date && isLocalDay(date)) {
        const actions = document.createElement('div');
        actions.className = 'draft-controls';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = timed ? 'Review date-only draft' : 'Copy to manual draft';
        button.setAttribute('aria-label', `${button.textContent}: ${entry.title}`);
        if (timed) button.setAttribute('aria-expanded', 'false');
        button.dataset.canvasDraft = '';
        const receipt = document.createElement('span');
        receipt.setAttribute('role', 'status');
        receipt.setAttribute('data-canvas-draft-status', '');
        const canReview = () => signedIn && !panel.hidden && document.visibilityState === 'visible' &&
          !button.disabled && reviewableSnapshot === snapshot && list.contains(button);
        const copyDraft = (feedback: HTMLElement) => {
          const result = prepareDraft(entry.title, date);
          feedback.textContent = result === 'dirty' ? 'The manual draft has unsaved changes. Nothing was copied.' :
            result === 'unavailable' ? 'The manual planner is unavailable. Nothing was copied.' : '';
          return result === 'prepared';
        };
        button.addEventListener('click', () => {
          if (!canReview()) return;
          if (!timed) {
            copyDraft(receipt);
            return;
          }
          if (timedReview?.trigger === button) {
            closeTimedReview(true);
            return;
          }
          closeTimedReview();
          const region = document.createElement('section');
          region.id = 'canvas-timed-draft-review';
          region.className = 'desk-feed-card';
          region.setAttribute('aria-labelledby', 'canvas-timed-draft-heading');
          const heading = document.createElement('h4');
          heading.id = 'canvas-timed-draft-heading';
          heading.textContent = 'Review date-only draft';
          const sourceTime = document.createElement('p');
          const shownTime = document.createElement('span');
          shownTime.textContent = `Canvas due time shown in ${snapshot.timeZone}: ${due.textContent}.`;
          const exactTime = document.createElement('time');
          exactTime.dateTime = entry.due.value;
          exactTime.textContent = entry.due.value;
          sourceTime.append(shownTime, ' Exact UTC time: ', exactTime);
          const conversion = document.createElement('p');
          conversion.id = 'canvas-timed-draft-date';
          conversion.textContent = `Use ${date} as the manual due date. The due time, time zone and source link will not be copied. Nothing is saved until you choose Add draft.`;
          const controls = document.createElement('div');
          controls.className = 'draft-controls';
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.textContent = 'Cancel review';
          const confirm = document.createElement('button');
          confirm.type = 'button';
          confirm.textContent = 'Copy date-only to draft';
          confirm.setAttribute('aria-describedby', conversion.id);
          const feedback = document.createElement('p');
          feedback.setAttribute('role', 'status');
          controls.append(cancel, confirm);
          region.append(heading, sourceTime, conversion, controls, feedback);
          const review = { region, trigger: button };
          timedReview = review;
          button.setAttribute('aria-expanded', 'true');
          button.setAttribute('aria-controls', region.id);
          item.append(region);
          const stillCurrent = () => timedReview === review && canReview() && item.contains(region);
          region.addEventListener('keydown', event => {
            if (!event.isTrusted || event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
                event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !stillCurrent() ||
                !region.contains(document.activeElement)) return;
            event.preventDefault();
            event.stopPropagation();
            closeTimedReview(true);
          });
          cancel.addEventListener('click', () => { if (stillCurrent()) closeTimedReview(true); });
          confirm.addEventListener('click', () => {
            if (stillCurrent() && copyDraft(feedback)) closeTimedReview();
          });
          cancel.focus();
        });
        actions.append(button, receipt);
        item.append(actions);
      }
      if (sourceHref && reviewableSnapshot === snapshot) {
        const href = sourceHref;
        const actions = document.createElement('div');
        actions.className = 'draft-controls';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Find in Inbox';
        button.setAttribute('aria-label', `Find in Inbox: ${entry.title}`);
        button.dataset.canvasInbox = '';
        const feedback = document.createElement('span');
        feedback.dataset.canvasInboxStatus = '';
        feedback.setAttribute('role', 'status');
        button.addEventListener('click', () => {
          if (!signedIn || panel.hidden || document.hidden || button.disabled ||
              reviewableSnapshot !== snapshot || !list.contains(button)) return;
          feedback.textContent = '';
          if (!findVisibleUpdate(href)) {
            feedback.textContent = 'No unique visible Inbox update for this exact source link. Inbox filters were not changed.';
          }
        });
        actions.append(button, feedback);
        item.append(actions);
      }
      if (date && isLocalDay(date) && sourceHref && reviewableSnapshot === snapshot) {
        // For a timed row, `date` was returned only after canonical UTC validation.
        const deadline = timed ? Date.parse(entry.due.value) : date;
        const dueDescription = timed ? `due time ${entry.due.value}` : `due date ${date}`;
        const href = sourceHref;
        const actions = document.createElement('div');
        actions.className = 'draft-controls';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Preview study time';
        button.setAttribute('aria-label', `Preview study time: ${entry.title} · Due ${timed ? entry.due.value : date}`);
        button.dataset.canvasStudyPreview = '';
        const feedback = document.createElement('span');
        feedback.dataset.canvasStudyStatus = '';
        feedback.setAttribute('role', 'status');
        const canPreview = () => signedIn && !panel.hidden && document.visibilityState === 'visible' &&
          !button.disabled && reviewableSnapshot === snapshot && list.contains(button) &&
          sourceHrefByRow.get(item) === href && !button.closest('[hidden], [inert]');
        button.addEventListener('click', event => {
          if (!event.isTrusted || !canPreview()) return;
          clearStudyPreview();
          const now = new Date();
          const result = previewStudyTime(deadline, now);
          studyFeedback = feedback;
          studyDay = localDay(now);
          const found = result.kind === 'slot' ?
            `Suggested 25 minutes: ${result.day} · ${result.start}–${result.end} local time, before Canvas ${dueDescription}.` :
            result.kind === 'unavailable' ? 'Load saved study hours and manual blocks in this tab to preview study time.' :
              result.kind === 'invalid-range' ? 'This Canvas deadline is beyond the next seven local days.' :
                `No 25-minute study time fits in the next seven local days before Canvas ${dueDescription}.`;
          const scope = result.kind === 'slot' || result.kind === 'no-fit' ?
            ` Checked ${studyDay} using last-loaded saved study hours and manual blocks. Other calendars are not checked.` : '';
          feedback.textContent = `${found}${scope} Nothing was saved.`;
          const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
          const pendingDue = typeof deadline === 'number' && deadline > now.getTime() ? deadline : Infinity;
          previewExpiresAt = Math.min(midnight.getTime(), pendingDue);
          previewTimer = window.setTimeout(clearStudyPreview, Math.max(1, previewExpiresAt - now.getTime()));
          if (result.kind !== 'slot') return;
          const copy = document.createElement('button');
          copy.type = 'button';
          copy.textContent = 'Copy title and time to block draft';
          const copyStatus = document.createElement('span');
          copyStatus.setAttribute('role', 'status');
          studyCopy = { button: copy, status: copyStatus };
          button.after(copy, copyStatus);
          const finish = (message: string, returnFocus = false) => {
            clearStudyPreview();
            if (returnFocus && canPreview()) button.focus();
            studyFeedback = feedback;
            feedback.textContent = message;
          };
          copy.addEventListener('click', copyEvent => {
            if (!copyEvent.isTrusted || studyCopy?.button !== copy || !canPreview() ||
                copy.parentElement !== actions || copy.closest('[hidden], [inert]')) return;
            const at = new Date();
            if (studyDay !== localDay(at) || at.getTime() >= previewExpiresAt) {
              clearStudyPreview();
              return;
            }
            const current = previewStudyTime(deadline, at);
            if (current.kind !== 'slot' || current.day !== result.day || current.start !== result.start ||
                current.end !== result.end) {
              finish('The study time changed. Preview again before copying. Nothing was copied.', true);
              return;
            }
            const outcome = prepareStudyBlock(current, entry.title);
            if (outcome === 'prepared') {
              finish('Title and time copied to the blank study block form. Nothing was added.');
            } else {
              copyStatus.textContent = outcome === 'dirty'
                ? 'Finish or clear your current study block draft before copying. Nothing was changed.'
                : 'The study block form is not ready in this tab. Nothing was changed.';
            }
          });
        });
        actions.append(button, feedback);
        item.append(actions);
      }
      return item;
    }));
    showLinks(snapshot.state !== 'disconnected');
  };

  const load = async (clear = false) => {
    if (!signedIn) return;
    active?.abort();
    const task = new AbortController();
    active = task;
    if (clear) clearDisplay();
    else invalidateDraftActions();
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
  const show = (visible: boolean) => {
    active?.abort();
    active = null;
    signedIn = visible;
    panel.hidden = !visible;
    clearDisplay();
    status.textContent = '';
    if (visible) void load(true);
  };
  return { show, findVisibleDeadline };
}
