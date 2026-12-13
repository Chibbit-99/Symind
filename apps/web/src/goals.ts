import { nextWeekdayOccurrence, weekdaySchedule } from '../../../packages/shared/src/weekday-schedule.ts';
import type { WeekdaySchedule } from '../../../packages/shared/src/weekday-schedule.ts';

const path = '/api/owner/goals/school-day';
const goalReviewHeader = 'X-Symind-Goal-Review';
type Goal = { localTime: string; timeZone: string; status: 'active' | 'paused'; nextRunAt: number | null };
type State = { sourceReady: boolean; dispatchEnabled: boolean; goal: Goal | null };
type Save = { action: 'save'; localTime: string; timeZone: string };
type Review = {
  change: Readonly<Save>;
  state: State;
  rawZone: string;
  version: string;
  schedule: Readonly<WeekdaySchedule>;
  firstSlot: number | null;
};
const saveLabel = (goal: Goal | null | undefined) =>
  goal?.status === 'paused' ? 'Resume weekday schedule' :
    goal?.status === 'active' ? 'Update weekday schedule' : 'Arm weekday schedule';

export function wireGoals() {
  const panel = document.getElementById('school-goal');
  const form = document.querySelector<HTMLFormElement>('#school-goal-form');
  const fields = form?.querySelector('fieldset');
  const localTime = form?.querySelector<HTMLInputElement>('#goal-time');
  const timeZone = form?.querySelector<HTMLInputElement>('#goal-zone');
  const status = document.getElementById('goal-status');
  const sourceAction = document.getElementById('goal-source-action');
  const sourceLink = sourceAction?.querySelector('a');
  const pause = document.querySelector<HTMLButtonElement>('#goal-pause');
  const submit = form?.querySelector<HTMLButtonElement>('button[type=submit]');
  const reviewPanel = document.getElementById('goal-review');
  const reviewedSchedule = document.getElementById('goal-review-schedule');
  const reviewedDispatch = document.getElementById('goal-review-dispatch');
  const cancel = document.querySelector<HTMLButtonElement>('#goal-review-cancel');
  const confirm = document.querySelector<HTMLButtonElement>('#goal-review-confirm');
  if (!panel || !form || !fields || !localTime || !timeZone || !status || !sourceAction || !sourceLink ||
    !pause || !submit || !reviewPanel || !reviewedSchedule || !reviewedDispatch || !cancel || !confirm) {
    return (_show: boolean) => {};
  }
  // Keep the displayed plan intact when the reviewed inputs change nothing.
  const unchanged = document.createTextNode(' No change from the last loaded weekday schedule. Nothing was saved.');
  const firstSlot = document.createElement('p');
  firstSlot.id = 'goal-review-first-slot';
  const deviceSlot = document.createElement('p');
  deviceSlot.id = 'goal-review-device-slot';
  deviceSlot.hidden = true;
  reviewedSchedule.after(firstSlot, deviceSlot);
  const reviewDescription = [confirm.getAttribute('aria-describedby'), firstSlot.id].filter(Boolean).join(' ');
  confirm.setAttribute('aria-describedby', reviewDescription);
  let version = 0;
  let pending = false;
  let pausePending = false;
  let pauseFocusHash: string | null = null;
  const releasePauseFocus = () => { pauseFocusHash = null; };
  pause.addEventListener('blur', releasePauseFocus);
  window.addEventListener('hashchange', releasePauseFocus);
  let last: State | null = null;
  let readyForReview = false;
  let initialRetryEligible = true;
  let retryOffered = false;
  let reviewVersion: string | null = null;
  let recovery: 'conflict' | 'uncertain' | 'uncertain-pause' | null = null;
  const outcomeUncertain = () => recovery === 'uncertain' || recovery === 'uncertain-pause';
  let review: Review | null = null;
  const elapsedNotice = document.createElement('p');
  elapsedNotice.id = 'goal-planned-elapsed';
  elapsedNotice.className = 'desk-settings-status';
  elapsedNotice.setAttribute('role', 'status');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Retry loading goal settings';
  retry.setAttribute('aria-describedby', status.id);
  status.tabIndex = -1;
  const plannedDeviceTime = document.createElement('p');
  plannedDeviceTime.id = 'goal-planned-device-time';
  plannedDeviceTime.hidden = true;
  status.after(plannedDeviceTime, elapsedNotice, retry);
  const clearDevicePlan = () => {
    plannedDeviceTime.hidden = true;
    plannedDeviceTime.replaceChildren();
  };
  const drawDevicePlan = () => {
    if (document.hidden) return;
    const goal = last?.goal;
    if (panel.hidden || !readyForReview || recovery !== null || !last?.sourceReady || !last.dispatchEnabled ||
        goal?.status !== 'active' || goal.nextRunAt === null) {
      clearDevicePlan();
      return;
    }
    const deviceFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const deviceZone = deviceFormat.resolvedOptions().timeZone;
    if (deviceZone === new Intl.DateTimeFormat(undefined, { timeZone: goal.timeZone }).resolvedOptions().timeZone) {
      clearDevicePlan();
      return;
    }
    // Reproject the same reported instant, not a second plan or a run receipt.
    const prefix = 'Last reported plan on this device: ';
    const suffix = ` (${deviceZone}).`;
    const when = new Date(goal.nextRunAt);
    const stamp = when.toISOString();
    const wall = deviceFormat.format(when);
    if (!plannedDeviceTime.hidden && plannedDeviceTime.querySelector('time')?.dateTime === stamp &&
        plannedDeviceTime.textContent === prefix + wall + suffix) return;
    const equivalent = document.createElement('time');
    equivalent.dateTime = stamp;
    equivalent.textContent = wall;
    plannedDeviceTime.replaceChildren(prefix, equivalent, suffix);
    plannedDeviceTime.hidden = false;
  };
  let boundaryTimer: number | undefined;
  const cancelBoundary = () => {
    if (boundaryTimer !== undefined) window.clearTimeout(boundaryTimer);
    boundaryTimer = undefined;
  };
  const clearElapsed = () => {
    cancelBoundary();
    if (elapsedNotice.textContent) elapsedNotice.textContent = '';
  };
  const drawElapsed = () => {
    cancelBoundary();
    const scheduled = last?.sourceReady && last.dispatchEnabled && last.goal?.status === 'active'
      ? last.goal.nextRunAt : null;
    if (panel.hidden || document.hidden || !readyForReview || typeof scheduled !== 'number' ||
        !Number.isSafeInteger(scheduled) || Math.abs(scheduled) > 8.64e15) {
      clearElapsed();
      return;
    }
    const remaining = scheduled - Date.now();
    if (remaining <= 0) {
      const text = 'The last reported planned time has passed on this device. This does not show whether ' +
        'the check ran. See Canvas check history for recorded outcomes.';
      if (elapsedNotice.textContent !== text) elapsedNotice.textContent = text;
      return;
    }
    clearElapsed();
    // A single local deadline for the displayed plan, not a poll or refresh.
    // Outside the timer range, wait for focus, visibility or a new server projection.
    if (remaining <= 2_147_483_647) boundaryTimer = window.setTimeout(drawElapsed, remaining);
  };
  const drawLocalPlan = () => {
    drawDevicePlan();
    drawElapsed();
  };
  document.addEventListener('visibilitychange', drawLocalPlan);
  window.addEventListener('focus', drawLocalPlan);
  window.addEventListener('pagehide', clearElapsed);
  const reflect = () => {
    retry.hidden = panel.hidden || !retryOffered;
    retry.textContent = outcomeUncertain() ? 'Check saved schedule' :
      recovery === 'conflict' ? 'Reload saved goal settings' : 'Retry loading goal settings';
    if (pending && !retry.hidden) retry.setAttribute('aria-disabled', 'true');
    else retry.removeAttribute('aria-disabled');
    fields.disabled = pending || !readyForReview || !last?.sourceReady || !reviewVersion || recovery !== null;
    // Keep the initiating control focusable while its real Pause request is pending.
    pause.disabled = pending && !pausePending;
    if (pausePending || recovery === 'uncertain-pause') pause.setAttribute('aria-disabled', 'true');
    else pause.removeAttribute('aria-disabled');
    pause.hidden = last?.goal?.status !== 'active';
    const showSourceAction = !panel.hidden && !pending && readyForReview && last?.sourceReady === false;
    sourceAction.hidden = !showSourceAction;
    if (showSourceAction) sourceLink.setAttribute('href', '#canvas-connection');
    else sourceLink.removeAttribute('href');
  };
  const clearReview = (moveFocus: boolean) => {
    const hadFocus = reviewPanel.contains(document.activeElement);
    review = null;
    reviewPanel.hidden = true;
    reviewedSchedule.textContent = '';
    firstSlot.replaceChildren();
    deviceSlot.hidden = true;
    deviceSlot.replaceChildren();
    confirm.setAttribute('aria-describedby', reviewDescription);
    reviewedDispatch.textContent = '';
    confirm.textContent = 'Confirm schedule';
    if (moveFocus && hadFocus && !panel.hidden) panel.focus();
  };
  const draw = (state: State, reportedVersion: string | null, checkSaved: boolean) => {
    const checkedUncertain = outcomeUncertain() && checkSaved;
    const recovered = recovery !== null && checkSaved && state.sourceReady && reportedVersion !== null;
    if (recovery === null) {
      localTime.value = state.goal?.localTime ?? '08:00';
      timeZone.value = state.goal?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    }
    if (recovered) recovery = null;
    last = state;
    reviewVersion = reportedVersion;
    initialRetryEligible = false;
    retryOffered = recovery !== null;
    const goal = state.goal;
    const disabled = 'Automatic Canvas checks are disabled for this deployment.';
    if (!state.sourceReady) status.textContent = 'Save an approved Canvas feed first.';
    else if (goal?.status === 'paused') status.textContent = 'Schedule paused. No new automatic checks will start for this goal.';
    else if (!goal) status.textContent = 'No weekday schedule is saved.';
    else if (!state.dispatchEnabled) status.textContent = 'Weekday schedule saved.';
    else if (goal.nextRunAt === null) status.textContent = 'Weekday schedule saved. No next check is scheduled.';
    else {
      const when = new Date(goal.nextRunAt);
      const goalFormat = new Intl.DateTimeFormat(undefined,
        { dateStyle: 'medium', timeStyle: 'short', timeZone: goal.timeZone });
      status.textContent = `Schedule armed. Next planned check: ${goalFormat.format(when)} (${goal.timeZone}).`;
    }
    if (!state.dispatchEnabled) status.textContent += ' ' + disabled;
    if (checkedUncertain) {
      status.textContent += goal ? ` Currently saved: ${goal.localTime} (${goal.timeZone}), ${goal.status === 'paused' ? 'paused' : 'not paused'}.` :
        ' No weekday schedule is currently saved.';
    }
    if (recovered) status.textContent += ' Your draft was kept. Review it again before saving.';
    else if (outcomeUncertain()) status.textContent += ' Check saved schedule before reviewing your draft again.';
    else if (recovery === 'conflict') status.textContent += ' Reload saved goal settings before reviewing your draft again.';
    else if (state.sourceReady && !reviewVersion) status.textContent += ' Schedule review is unavailable. Reload before changing it.';
    readyForReview = true;
    drawLocalPlan();
  };
  const request = async (change?: { action: 'pause' } | Readonly<Save>, approved?: string, checkSaved = false) => {
    if (panel.hidden || (change && pending) || (change?.action === 'pause' && recovery === 'uncertain-pause') ||
      (change?.action === 'save' && (!readyForReview || recovery !== null || !approved || approved !== reviewVersion))) return;
    clearReview(true);
    const ticket = ++version;
    pending = true;
    pausePending = change?.action === 'pause';
    pauseFocusHash = pausePending && document.activeElement === pause ? location.hash : null;
    let handoffPauseFocus = false;
    let handoffPauseRecovery = false;
    let transient = true;
    // A transport failure or 503 can arrive after a mutation. Verify the
    // current state with an explicit read rather than replaying the action.
    let unconfirmed = change?.action;
    const pauseFocusHeld = () => pausePending && pauseFocusHash === location.hash &&
      document.activeElement === pause && document.hasFocus() && !document.hidden;
    if (retryOffered) status.textContent = 'Checking goal settings…';
    readyForReview = false;
    clearDevicePlan();
    clearElapsed();
    reflect();
    try {
      const response = await fetch(path, change ? {
        method: 'POST', headers: { 'Content-Type': 'application/json',
          ...(change.action === 'save' && approved ? { [goalReviewHeader]: approved } : {}),
        }, body: JSON.stringify(change),
      } : { cache: 'no-store' });
      transient = response.status === 429 || response.status === 503;
      unconfirmed = response.status === 503 || (change?.action === 'pause' && response.ok) ? change?.action : undefined;
      if (change?.action === 'save' && response.status === 412) {
        if (ticket === version) {
          recovery = 'conflict';
          retryOffered = true;
          reviewVersion = null;
          status.textContent = 'The saved schedule or Canvas connection changed. Your draft was kept. Reload saved goal settings before reviewing again.';
        }
        return;
      }
      if (!response.ok) throw new Error(response.status === 400 ? 'Use a valid time and time zone, such as Australia/Sydney.' :
        response.status === 409 ? 'Save an approved Canvas feed first.' : 'Goal settings are unavailable.');
      const state: State = await response.json();
      unconfirmed = undefined;
      if (ticket === version) {
        const shouldHandoffPause = state.goal?.status === 'paused' && pauseFocusHeld();
        const returned = response.headers.get(goalReviewHeader);
        const usable = returned && /^v1\.[1-9][0-9]{0,15}\.(none|[1-9][0-9]{0,15})$/.test(returned) ? returned : null;
        draw(state, usable, checkSaved);
        handoffPauseFocus = shouldHandoffPause;
        if (change) document.dispatchEvent(new Event('symind-goal-settings'));
      }
    } catch (error) {
      if (ticket === version) {
        if (unconfirmed) {
          recovery = unconfirmed === 'pause' ? 'uncertain-pause' : 'uncertain';
          retryOffered = true;
          reviewVersion = null;
          handoffPauseRecovery = unconfirmed === 'pause' && pauseFocusHeld();
          status.textContent = unconfirmed === 'pause' ?
            'Could not confirm whether the schedule was paused. It may still be active. Your draft was kept. Check saved schedule before trying again.' :
            'Could not confirm whether the schedule was saved. Your draft was kept. Check saved schedule before reviewing again.';
        } else {
          retryOffered = !change && transient && (recovery !== null || (initialRetryEligible && last === null));
          if (!retryOffered) initialRetryEligible = false;
          const message = error instanceof Error ? error.message : 'Goal settings are unavailable.';
          status.textContent = retryOffered ? 'Goal settings are temporarily unavailable.' :
            message + ' Reload this page before reviewing another schedule change.';
        }
      }
    } finally {
      if (ticket === version) {
        pending = false;
        pausePending = false;
        releasePauseFocus();
        const heldRetry = document.activeElement === retry && document.hasFocus() && !document.hidden;
        reflect();
        if (heldRetry && retry.hidden && !panel.hidden) status.focus({ preventScroll: true });
        const active = document.activeElement;
        if (handoffPauseRecovery && !retry.hidden && active === pause) retry.focus();
        if (handoffPauseFocus && !panel.hidden && (active === pause || active === document.body)) {
          (fields.disabled ? panel : submit).focus();
        }
      }
    }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || pending || fields.disabled || !readyForReview || !last?.sourceReady || !reviewVersion || review) return;
    const rawZone = timeZone.value;
    const change = { action: 'save', localTime: localTime.value, timeZone: rawZone.trim() } as const;
    const interpreted = weekdaySchedule(change.localTime, change.timeZone);
    if (!interpreted) {
      status.textContent = 'Use a valid time and time zone, such as Australia/Sydney.';
      timeZone.focus();
      return;
    }
    const saved = last.goal?.status === 'active' ? weekdaySchedule(last.goal.localTime, last.goal.timeZone) : null;
    if (saved && saved.localTime === interpreted.localTime && saved.timeZone === interpreted.timeZone) {
      if (unchanged.parentNode !== status) status.append(unchanged);
      return;
    }
    unchanged.remove();
    const next = nextWeekdayOccurrence(Date.now(), interpreted);
    review = { change, state: last, rawZone, version: reviewVersion, schedule: interpreted, firstSlot: next };
    const zone = interpreted.timeZone === change.timeZone ? interpreted.timeZone :
      `${interpreted.timeZone} (entered as ${change.timeZone})`;
    reviewedSchedule.textContent = `Monday to Friday at ${interpreted.localTime} in ${zone}. School holidays are not skipped.`;
    if (next === null) {
      firstSlot.textContent = 'A future weekday slot could not be calculated on this device.';
    } else {
      const time = document.createElement('time');
      time.dateTime = new Date(next).toISOString();
      time.textContent = new Intl.DateTimeFormat(undefined, {
        dateStyle: 'full', timeStyle: 'short', timeZone: interpreted.timeZone,
      }).format(next);
      firstSlot.replaceChildren('First future weekday slot at review time: ', time,
        ` (${interpreted.timeZone}). This preview does not schedule a check.`);
      const deviceFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });
      const deviceZone = deviceFormat.resolvedOptions().timeZone;
      if (deviceZone !== interpreted.timeZone) {
        const equivalent = document.createElement('time');
        equivalent.dateTime = time.dateTime;
        equivalent.textContent = deviceFormat.format(next);
        deviceSlot.replaceChildren('On this device at review time: ', equivalent, ` (${deviceZone}).`);
        deviceSlot.hidden = false;
        confirm.setAttribute('aria-describedby', `${reviewDescription} ${deviceSlot.id}`);
      }
    }
    reviewedDispatch.textContent = last.dispatchEnabled ?
      'This deployment allows automatic checks. Saving the schedule does not run a check now.' :
      'Automatic checks are currently disabled for this deployment. Saving only records the schedule.';
    confirm.textContent = saveLabel(last.goal);
    reviewPanel.hidden = false;
    cancel.focus();
  });
  const draftMatches = ({ change, rawZone }: Review) =>
    change.localTime === localTime.value && rawZone === timeZone.value;
  const dismissForEdit = () => {
    clearReview(false);
    status.textContent = 'Draft changed. Review the schedule again before saving.';
  };
  const onDraftInput = () => {
    unchanged.remove();
    if (review && !draftMatches(review)) dismissForEdit();
  };
  form.addEventListener('input', onDraftInput);
  form.addEventListener('change', onDraftInput);
  cancel.addEventListener('click', () => {
    if (!review || panel.hidden) return;
    clearReview(false);
    status.textContent = 'Review canceled. The saved schedule did not change.';
    submit.focus();
  });
  confirm.addEventListener('click', () => {
    const shown = review;
    if (!shown || reviewPanel.hidden || panel.hidden) return;
    if (pending || fields.disabled || !readyForReview || !last?.sourceReady || shown.state !== last ||
      shown.version !== reviewVersion || !draftMatches(shown)) {
      dismissForEdit();
      if (!submit.disabled && !fields.disabled) submit.focus();
      else panel.focus();
      return;
    }
    // The preview is deliberately frozen on screen. Recheck only on Confirm:
    // a passed slot or clock adjustment must not silently change what was reviewed.
    if (nextWeekdayOccurrence(Date.now(), shown.schedule) !== shown.firstSlot) {
      clearReview(false);
      status.textContent = 'The first future weekday slot changed. Review the schedule again before saving.';
      submit.focus();
      return;
    }
    void request(shown.change, shown.version);
  });
  pause.addEventListener('click', () => {
    if (!pause.hidden && !pending) void request({ action: 'pause' });
  });
  retry.addEventListener('click', () => {
    if (!retryOffered || retry.hidden || !retry.isConnected || panel.hidden || pending || document.hidden) return;
    void request(undefined, undefined, recovery !== null);
  });
  document.addEventListener('symind-canvas-settings', () => {
    if (recovery !== 'uncertain-pause') void request();
  });
  return (show: boolean) => {
    version++;
    panel.hidden = !show;
    pending = false;
    pausePending = false;
    releasePauseFocus();
    readyForReview = false;
    last = null;
    initialRetryEligible = show;
    retryOffered = false;
    recovery = null;
    reviewVersion = null;
    clearDevicePlan();
    clearElapsed();
    clearReview(false);
    status.textContent = show ? 'Checking goal settings…' : '';
    form.reset();
    reflect();
    if (show) void request();
  };
}
