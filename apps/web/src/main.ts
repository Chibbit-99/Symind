import { wireCanvasActivity } from './canvas-activity.ts';
import { wireCanvasToday } from './canvas-today.ts';
import { wireInbox } from './inbox.ts';
import { wireGoals } from './goals.ts';
import { wireCanvasConnection } from './canvas.ts';
import { wireFocusTimer } from './focus-timer.ts';
import { wireQuickReview } from './quick-review.ts';
import { wirePlanner } from './planner.ts';
import { wirePracticeTarget } from './practice-target.ts';
import { wireCalendarPreview } from './calendar.ts';
import { isHealth } from '../../../packages/shared/src/contracts.ts';

function wireServiceState() {
  const badge = document.getElementById('service-status');
  const guidance = document.getElementById('offline-local-help');
  if (!badge) return (_ownerVisible: boolean) => {};

  let ownerVisible = false;
  let interrupted = false;
  let health: 'checking' | 'ready' | 'unavailable' = 'checking';
  const show = () => {
    const offline = navigator.onLine === false;
    if (offline) interrupted = true;
    if (guidance) guidance.hidden = !offline || !ownerVisible;
    // An online event describes the browser, not a verified Worker response.
    const state = offline ? 'offline' : interrupted ? 'unverified' : health;
    const text = {
      offline: 'Browser offline',
      unverified: 'Browser online; Worker not rechecked',
      checking: 'Checking the Worker…',
      ready: 'Worker connected',
      unavailable: 'Worker unavailable',
    }[state];
    if (badge.textContent !== text) badge.textContent = text;
    badge.dataset.state = state;
  };
  window.addEventListener('offline', () => { interrupted = true; show(); });
  window.addEventListener('online', show);
  show();

  void (async () => {
    try {
      const response = await fetch('/api/health', { cache: 'no-store' });
      const value: unknown = await response.json();
      if (!response.ok || !isHealth(value)) throw new Error('Service unavailable');
      health = 'ready';
    } catch {
      health = 'unavailable';
    }
    show();
  })();

  return (visible: boolean) => { ownerVisible = visible; show(); };
}

const showServiceOwner = wireServiceState();
const planner = wirePlanner();
const showCalendar = wireCalendarPreview(planner.prepareCalendarDeadline, planner.showSavedFileDeadlineCounts);
const showFocusTimer = wireFocusTimer();
const showQuickReview = wireQuickReview();
const showPracticeTarget = wirePracticeTarget();
const showCanvas = wireCanvasConnection();
const showGoals = wireGoals();
const showInbox = wireInbox();
const showActivity = wireCanvasActivity();
const showCanvasToday = wireCanvasToday();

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

  type View = 'signed-in' | 'signed-out' | 'signing-out' | 'locked' | 'local-locked';
  let view: View = 'signed-out';
  // A bootstrap probe (initial or retried) must never override an
  // explicit sign-in, sign-out or local lock.
  let explicitAction = false;
  let sessionPending = false;
  const beginExplicitAction = () => {
    explicitAction = true;
    retrySession.hidden = true;
  };
  const unconfirmed = 'This tab is locked. Sign-out could not be confirmed. ' +
    'Reloading or using another tab may still show signed-in data. Retry sign-out or sign in again here.';
  const localLockNotice = 'This tab is locked locally. You are not signed out, other tabs are unchanged, and reloading may reopen private views. ' +
    'Sign in here to reopen this tab, or choose Sign out to end the session.';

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
    showFocusTimer(signedIn);
    showQuickReview(signedIn);
    showPracticeTarget(signedIn);
    showCanvas(signedIn);
    showGoals(signedIn);
    showInbox(signedIn);
    showActivity(signedIn);
    showCanvasToday(signedIn);
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.hidden || submit.disabled) return;
    beginExplicitAction();
    const previousView = view;
    const handoff = heading !== null && form.contains(document.activeElement);
    if (handoff) heading.focus();
    submit.disabled = true;
    logout.disabled = true;
    const token = input.value.trim();
    input.value = '';
    const signInFailed = (message: string) => {
      if (previousView === 'locked') show('locked', message + ' ' + unconfirmed);
      else if (previousView === 'local-locked') show('local-locked', message + ' ' + localLockNotice);
      else show('signed-out', message);
      if (handoff && document.activeElement === heading) input.focus();
    };
    try {
      const response = await fetch('/api/owner/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
      });
      if (response.ok) {
        const stillHere = handoff && (document.activeElement === heading || form.contains(document.activeElement));
        show('signed-in', 'Signed in as the owner.');
        if (stillHere) today?.focus();
      } else signInFailed(response.status === 401 ? 'That access token is not valid.' : 'Sign-in is unavailable.');
    } catch { signInFailed('Unable to contact the Worker.'); }
    finally {
      submit.disabled = false;
      logout.disabled = false;
      lock.disabled = view !== 'signed-in';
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

  const sessionUnavailable = (message: string, temporary: boolean) => {
    if (explicitAction) return;
    const handoff = !temporary && document.activeElement === retrySession;
    status.textContent = message;
    retrySession.hidden = !temporary;
    if (handoff) heading?.focus();
  };

  const checkSession = async (retry: boolean) => {
    if (explicitAction || sessionPending) return;
    sessionPending = true;
    const focusedRetry = retry && document.activeElement === retrySession;
    if (retry) {
      retrySession.setAttribute('aria-disabled', 'true');
      status.textContent = 'Checking sign-in…';
    }
    try {
      const response = await fetch('/api/owner/session', { cache: 'no-store' });
      if (explicitAction) return;
      if (!response.ok) {
        if (response.status === 429) sessionUnavailable('Session checks are temporarily limited. Try again shortly.', true);
        else if (response.status === 503) {
          const failure: { error?: unknown } | null = await response.json().catch(() => null);
          if (failure?.error === 'owner_setup_required') {
            sessionUnavailable('Owner sign-in is not configured or is unavailable.', false);
          } else sessionUnavailable('The Worker could not check your session.', true);
        } else sessionUnavailable('Owner sign-in is not configured or is unavailable.', false);
        return;
      }
      const state: { authenticated?: unknown } | null = await response.json().catch(() => null);
      if (explicitAction) return;
      if (typeof state?.authenticated !== 'boolean') {
        sessionUnavailable('Owner sign-in is not configured or is unavailable.', false);
        return;
      }
      const handoff = focusedRetry && document.activeElement === retrySession;
      if (state.authenticated) {
        show('signed-in', 'Signed in as the owner.');
        if (handoff) today?.focus();
      } else {
        show('signed-out', 'Sign in with your deployment’s access token.');
        if (handoff) input.focus();
      }
    } catch {
      sessionUnavailable('Unable to contact the Worker.', true);
    } finally {
      sessionPending = false;
      retrySession.removeAttribute('aria-disabled');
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
