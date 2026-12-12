import { wireAppearance } from './appearance.ts';
import { wireCanvasActivity } from './canvas-activity.ts';
import { wireCanvasToday } from './canvas-today.ts';
import { wireInbox } from './inbox.ts';
import { watchInitialOwnerFragment } from './owner-initial-fragment.ts';
import { wireGoals } from './goals.ts';
import { wireCanvasConnection } from './canvas.ts';
import { wireFocusTimer } from './focus-timer.ts';
import { wireQuickReview } from './quick-review.ts';
import { wirePlanner } from './planner.ts';
import { wirePracticeTarget } from './practice-target.ts';
import { wireCalendarPreview } from './calendar.ts';
import { wireCalendarDateComparison } from './calendar-date-comparison.ts';
import { isHealth } from '../../../packages/shared/src/contracts.ts';

const HEALTH_CHECK_TIMEOUT_MS = 8_000;

function wireServiceState() {
  const badge = document.getElementById('service-status');
  const guidance = document.getElementById('offline-local-help');
  const reason = document.getElementById('offline-local-reason');
  const retry = document.querySelector<HTMLButtonElement>('#service-recheck');
  if (!badge || !retry) return (_ownerVisible: boolean) => {};

  let ownerVisible = false;
  let offline = navigator.onLine === false;
  let needsRecheck = offline;
  let health: 'checking' | 'ready' | 'unavailable' = 'checking';
  type HealthAttempt = { controller: AbortController; manual: boolean; timer: number };
  let active: HealthAttempt | null = null;

  const show = () => {
    if (guidance && reason) {
      // Keep the previous reason while an explicit recheck is in flight.
      const message = offline ? 'This browser is offline. Keep this tab open; an offline reload will not reopen private views.' :
        needsRecheck ? 'The browser is back online, but this tab has not rechecked the Worker.' :
          health === 'unavailable' ? 'This tab could not reach or verify the Worker.' : '';
      const hide = !ownerVisible || !message;
      const restoreFocus = hide && ownerVisible && guidance.contains(document.activeElement);
      const text = hide ? '' : message;
      if (reason.textContent !== text) reason.textContent = text;
      guidance.hidden = hide;
      if (restoreFocus) badge.focus();
    }
    // A browser connectivity event never verifies the Worker or the owner.
    const state = offline ? 'offline' : active?.manual ? 'checking' : needsRecheck ? 'unverified' : health;
    const text = {
      offline: 'Browser offline',
      unverified: 'Browser online; Worker not rechecked',
      checking: 'Checking the Worker…',
      ready: 'Worker connected',
      unavailable: 'Worker unavailable',
    }[state];
    if (badge.textContent !== text) badge.textContent = text;
    badge.dataset.state = state;
    retry.hidden = offline || (!active?.manual && state !== 'unverified' && state !== 'unavailable');
    if (active) retry.setAttribute('aria-disabled', 'true');
    else retry.removeAttribute('aria-disabled');
  };

  const invalidate = () => {
    const pending = active;
    active = null;
    needsRecheck = true;
    if (pending) {
      window.clearTimeout(pending.timer);
      pending.controller.abort();
    }
  };
  const onConnectivity = () => {
    const next = navigator.onLine === false;
    if (offline !== next) {
      offline = next;
      invalidate();
    }
    show();
  };
  window.addEventListener('offline', onConnectivity);
  window.addEventListener('online', onConnectivity);
  window.addEventListener('pagehide', () => { invalidate(); show(); });

  const finish = (attempt: HealthAttempt, next: 'ready' | 'unavailable') => {
    if (active !== attempt) return;
    window.clearTimeout(attempt.timer);
    active = null;
    if (offline || navigator.onLine === false) { onConnectivity(); return; }
    const handoff = attempt.manual && next === 'ready' && document.activeElement === retry;
    health = next;
    needsRecheck = false;
    show();
    if (handoff) badge.focus();
  };
  const check = async (manual: boolean) => {
    if (active || (manual && (offline || navigator.onLine === false || retry.hidden))) return;
    const controller = new AbortController();
    const attempt: HealthAttempt = {
      manual, controller, timer: window.setTimeout(() => {
        // Release this attempt even if a delayed response or body ignores cancellation.
        finish(attempt, 'unavailable');
        controller.abort();
      }, HEALTH_CHECK_TIMEOUT_MS),
    };
    active = attempt;
    show();
    let next: 'ready' | 'unavailable' = 'unavailable';
    try {
      const response = await fetch('/api/health', {
        cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error', signal: attempt.controller.signal,
      });
      const body: unknown = await response.json();
      if (response.ok && isHealth(body)) next = 'ready';
    } catch { /* Transport errors do not verify the Worker. */ }
    finish(attempt, next);
  };

  guidance?.addEventListener('click', event => {
    // A stale shortcut cannot take a locked or already recovered tab anywhere.
    if (!ownerVisible || guidance.hidden) event.preventDefault();
  });
  retry.addEventListener('click', () => { void check(true); });
  show();
  void check(false);

  return (visible: boolean) => { ownerVisible = visible; show(); };
}

function wireDeskOwnerOrder() {
  const rail = document.querySelector<HTMLElement>('.desk-rail');
  const layout = rail?.parentElement;
  const owner = rail?.querySelector<HTMLElement>(':scope > .desk-owner');
  if (!rail || !layout || !owner) return (_signedIn: boolean) => {};
  const compact = window.matchMedia('(max-width: 850px)');
  let signedIn = false;
  const arrange = () => {
    // On phones the visible workspace follows the top navigation. Match that
    // order for Tab and screen-reader traversal without changing desktop.
    const destination = signedIn && compact.matches ? layout : rail;
    if (owner.parentElement === destination) return;
    const focused = document.activeElement;
    destination.append(owner);
    // Some engines blur a focused descendant during a same-document move.
    if (focused instanceof HTMLElement && owner.contains(focused) && document.activeElement !== focused &&
        !focused.closest('[hidden], [inert]') && !focused.matches(':disabled')) focused.focus({ preventScroll: true });
  };
  compact.addEventListener('change', arrange);
  return (visible: boolean) => {
    signedIn = visible;
    arrange();
  };
}

function wireDeskLocation() {
  const nav = document.getElementById('desk-nav');
  const links = document.querySelectorAll<HTMLAnchorElement>('#desk-nav a[href], .desk-view-tabs a[href]');
  const routes = '#planner, #subjects, #inbox, #activity, #school-goal, #canvas-connection, #calendar-preview';
  const reflect = () => {
    // Mirror the CSS's native fragment matching, including nested Subjects.
    // An unmatched target in the content does not select a destination.
    const target = document.querySelector('.desk-content :target');
    const route = target ? target.closest(routes)?.id : 'planner';
    for (const link of links) {
      const value = Boolean(nav && !nav.hidden && route && link.hash === `#${route}` && link.getClientRects().length);
      if (value) {
        if (link.getAttribute('aria-current') !== 'location') link.setAttribute('aria-current', 'location');
      } else if (link.hasAttribute('aria-current')) link.removeAttribute('aria-current');
    }
  };
  window.addEventListener('hashchange', reflect);
  window.addEventListener('resize', reflect);
  return reflect;
}

wireAppearance();
const reflectDeskLocation = wireDeskLocation();
const arrangeDeskOwner = wireDeskOwnerOrder();
const showServiceOwner = wireServiceState();
const focusTimer = wireFocusTimer();
const planner = wirePlanner(focusTimer.prepareDuration);
const { show: showCalendar, currentCanvasWeekExclusions } = wireCalendarPreview(
  planner.prepareCalendarDeadline, planner.showSavedFileDeadlineCounts,
  planner.avoidCalendarEvent, planner.clearCalendarConflict, planner.avoidWeeklyCalendarEvent);
const showCalendarDateComparison = wireCalendarDateComparison();
const showQuickReview = wireQuickReview();
const showPracticeTarget = wirePracticeTarget();
const showCanvas = wireCanvasConnection();
const showGoals = wireGoals();
const { show: showActivity, findVisibleCheck } = wireCanvasActivity(scheduledAt => findVisibleCheckUpdate(scheduledAt));
const { show: showInbox, findVisibleUpdate, findVisibleCheckUpdate } =
  wireInbox(sourceHref => findVisibleDeadline(sourceHref), findVisibleCheck);
const { show: showCanvasToday, findVisibleDeadline } = wireCanvasToday(planner.prepareCalendarDeadline,
  findVisibleUpdate, planner.previewCanvasDeadline, planner.prepareCanvasStudyBlock, planner.previewCanvasWeek,
  currentCanvasWeekExclusions);

async function ownerAccess() {
  const status = document.getElementById('owner-status');
  const heading = document.getElementById('owner-heading');
  const today = document.querySelector<HTMLAnchorElement>('#desk-nav a[href="#planner"]');
  const form = document.querySelector<HTMLFormElement>('#owner-login');
  const retrySession = document.querySelector<HTMLButtonElement>('#owner-retry-session');
  const input = document.querySelector<HTMLInputElement>('#owner-token');
  const logout = document.querySelector<HTMLButtonElement>('#owner-logout');
  const lock = document.querySelector<HTMLButtonElement>('#owner-lock');
  const lockHelp = document.getElementById('owner-lock-help');
  const submit = form?.querySelector('button');
  if (!status || !form || !input || !logout || !lock || !lockHelp || !submit || !retrySession) return;

  type View = 'signed-in' | 'signed-out' | 'signing-out' | 'locked' | 'local-locked' | 'history-locked';
  let view: View = 'signed-out';
  // A bootstrap probe (initial or retried) must never override an
  // explicit sign-in, sign-out or local lock.
  let explicitAction = false;
  let sessionCheck: AbortController | null = null;
  let loginRequest: AbortController | null = null;
  const finishInitialFragment = watchInitialOwnerFragment();
  const beginExplicitAction = () => {
    finishInitialFragment(false);
    explicitAction = true;
    retrySession.hidden = true;
  };
  const unconfirmed = 'This tab is locked. Sign-out could not be confirmed. ' +
    'Reloading or using another tab may still show signed-in data. Retry sign-out or sign in again here.';
  const localLockNotice = 'This tab is locked locally. You are not signed out, other tabs are unchanged, and reloading may reopen private views. ' +
    'Sign in here to reopen this tab, or choose Sign out to end the session.';
  const historyLockNotice = 'This tab was locked when the page was suspended. Sign in to reopen it. Locking does not delete saved drafts.';

  const show = (next: View, message: string) => {
    view = next;
    const signedIn = next === 'signed-in';
    status.textContent = message;
    retrySession.hidden = true;
    form.hidden = signedIn || next === 'signing-out';
    lock.hidden = !signedIn;
    lockHelp.hidden = !signedIn;
    lock.disabled = !signedIn || submit.disabled;
    logout.hidden = next === 'signed-out';
    logout.disabled = next === 'signing-out' || submit.disabled;
    logout.textContent = next === 'locked' ? 'Retry sign-out' : 'Sign out';
    showServiceOwner(signedIn);
    planner.show(signedIn);
    showCalendar(signedIn);
    showCalendarDateComparison(signedIn);
    focusTimer.show(signedIn);
    showQuickReview(signedIn);
    showPracticeTarget(signedIn);
    showCanvas(signedIn);
    showGoals(signedIn);
    showInbox(signedIn);
    showActivity(signedIn);
    showCanvasToday(signedIn);
    arrangeDeskOwner(signedIn);
    reflectDeskLocation();
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.hidden || submit.disabled) return;
    beginExplicitAction();
    const previousView = view;
    const request = new AbortController();
    loginRequest = request;
    const handoff = heading !== null && form.contains(document.activeElement);
    if (handoff) heading.focus();
    submit.disabled = true;
    logout.disabled = true;
    const token = input.value.trim();
    input.value = '';
    const signInFailed = (message: string) => {
      if (previousView === 'locked') show('locked', message + ' ' + unconfirmed);
      else if (previousView === 'local-locked') show('local-locked', message + ' ' + localLockNotice);
      else if (previousView === 'history-locked') show('history-locked', message + ' ' + historyLockNotice);
      else show('signed-out', message);
      if (handoff && document.activeElement === heading) input.focus();
    };
    try {
      const response = await fetch('/api/owner/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
        signal: request.signal,
      });
      if (loginRequest !== request) return;
      if (response.ok) {
        const stillHere = handoff && (document.activeElement === heading || form.contains(document.activeElement));
        show('signed-in', 'Signed in as the owner.');
        if (stillHere) today?.focus();
      } else signInFailed(response.status === 401 ? 'That access token is not valid.' : 'Sign-in is unavailable.');
    } catch {
      if (loginRequest === request) signInFailed('Unable to contact the Worker.');
    } finally {
      if (loginRequest === request) {
        loginRequest = null;
        submit.disabled = false;
        logout.disabled = false;
        lock.disabled = view !== 'signed-in';
      }
    }
  });
  lock.addEventListener('click', () => {
    if (view !== 'signed-in' || lock.hidden || lock.disabled) return;
    beginExplicitAction();
    const handoff = document.activeElement === lock;
    input.value = '';
    show('local-locked', localLockNotice);
    if (handoff) input.focus();
  });

  logout.addEventListener('click', async () => {
    if (logout.disabled || logout.hidden) return;
    beginExplicitAction();
    const handoff = heading !== null && document.activeElement === logout;
    if (handoff) heading.focus();
    input.value = '';
    // Clear and invalidate the owner presentation before sending the request.
    // A failed response says nothing about revocation, so do not reopen it.
    show('signing-out', 'This tab is locked. Signing out…');
    try {
      const response = await fetch('/api/owner/logout', { method: 'POST' });
      if (!response.ok) throw new Error('Sign-out failed');
      show('signed-out', 'Signed out.');
    } catch {
      show('locked', unconfirmed);
      if (handoff && document.activeElement === heading) logout.focus();
    }
  });

  // Clear the protected presentation before a possibly retained document freezes.
  // Returning to that document never restarts a session check or restores its private view.
  window.addEventListener('pagehide', event => {
    if (!event.persisted) return;
    input.value = '';
    if (view !== 'signed-in' && !loginRequest && !sessionCheck && retrySession.hidden) return;

    const oldLogin = loginRequest;
    const oldCheck = sessionCheck;
    loginRequest = null;
    sessionCheck = null;
    beginExplicitAction();
    retrySession.removeAttribute('aria-disabled');
    submit.disabled = false;
    if (view === 'locked') show('locked', unconfirmed);
    else if (view === 'local-locked') show('local-locked', localLockNotice);
    else if (view !== 'signing-out') {
      show(view === 'signed-out' ? 'signed-out' : 'history-locked', historyLockNotice);
    }
    oldLogin?.abort();
    oldCheck?.abort();
  });

  const sessionUnavailable = (message: string, temporary: boolean) => {
    if (explicitAction) return;
    const handoff = !temporary && document.activeElement === retrySession;
    status.textContent = message;
    retrySession.hidden = !temporary;
    if (handoff) heading?.focus();
  };

  const checkSession = async (retry: boolean) => {
    if (explicitAction || sessionCheck) return;
    const request = new AbortController();
    sessionCheck = request;
    const stillCurrent = () => !explicitAction && sessionCheck === request;
    const focusedRetry = retry && document.activeElement === retrySession;
    if (retry) {
      retrySession.setAttribute('aria-disabled', 'true');
      status.textContent = 'Checking sign-in…';
    }
    try {
      const response = await fetch('/api/owner/session', { cache: 'no-store', signal: request.signal });
      if (!stillCurrent()) return;
      if (!response.ok) {
        if (response.status === 429) sessionUnavailable('Session checks are temporarily limited. Try again shortly.', true);
        else if (response.status === 503) {
          const failure: { error?: unknown } | null = await response.json().catch(() => null);
          if (!stillCurrent()) return;
          if (failure?.error === 'owner_setup_required') {
            sessionUnavailable('Owner sign-in is not configured or is unavailable.', false);
          } else sessionUnavailable('The Worker could not check your session.', true);
        } else sessionUnavailable('Owner sign-in is not configured or is unavailable.', false);
        return;
      }
      const state: { authenticated?: unknown } | null = await response.json().catch(() => null);
      if (!stillCurrent()) return;
      if (typeof state?.authenticated !== 'boolean') {
        sessionUnavailable('Owner sign-in is not configured or is unavailable.', false);
        return;
      }
      const handoff = focusedRetry && document.activeElement === retrySession;
      if (state.authenticated) {
        show('signed-in', 'Signed in as the owner.');
        if (!retry) finishInitialFragment(true);
        if (handoff) today?.focus();
      } else {
        show('signed-out', 'Sign in with your deployment’s access token.');
        if (handoff) input.focus();
      }
    } catch {
      if (stillCurrent()) sessionUnavailable('Unable to contact the Worker.', true);
    } finally {
      if (!retry) finishInitialFragment(false);
      if (sessionCheck === request) {
        sessionCheck = null;
        retrySession.removeAttribute('aria-disabled');
      }
    }
  };
  retrySession.addEventListener('click', () => {
    if (!retrySession.hidden) void checkSession(true);
  });
  await checkSession(false);
}

void ownerAccess();

if (window.isSecureContext && 'serviceWorker' in navigator) {
  // Sign-in and the local planner stay usable if this optional registration fails.
  void navigator.serviceWorker.register('/symind-sw.js', { updateViaCache: 'none' }).catch(() => {});
}
