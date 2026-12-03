import { wireCanvasActivity } from './canvas-activity.ts';
import { wireCanvasToday } from './canvas-today.ts';
import { wireInbox } from './inbox.ts';
import { wireGoals } from './goals.ts';
import { wireCanvasConnection } from './canvas.ts';
import { wireFocusTimer } from './focus-timer.ts';
import { wireQuickReview } from './quick-review.ts';
import { wirePlanner } from './planner.ts';
import { wireCalendarPreview } from './calendar.ts';
import { isHealth } from '../../../packages/shared/src/contracts.ts';

async function showServiceState() {
  const badge = document.getElementById('service-status');
  if (!badge) return;
  try {
    const response = await fetch('/api/health', { cache: 'no-store' });
    const value: unknown = await response.json();
    if (!response.ok || !isHealth(value)) throw new Error('Service unavailable');
    badge.textContent = 'Worker connected';
    badge.dataset.state = 'ready';
  } catch {
    badge.textContent = 'Worker unavailable';
    badge.dataset.state = 'offline';
  }
}

void showServiceState();
const showCalendar = wireCalendarPreview();
const showPlanner = wirePlanner();
const showFocusTimer = wireFocusTimer();
const showQuickReview = wireQuickReview();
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
  const input = document.querySelector<HTMLInputElement>('#owner-token');
  const logout = document.querySelector<HTMLButtonElement>('#owner-logout');
  const submit = form?.querySelector('button');
  if (!status || !form || !input || !logout || !submit) return;

  type View = 'signed-in' | 'signed-out' | 'signing-out' | 'locked';
  let view: View = 'signed-out';
  // An initial session probe must never override an explicit owner action.
  let explicitAction = false;
  const unconfirmed = 'This tab is locked. Sign-out could not be confirmed. ' +
    'Reloading or using another tab may still show signed-in data. Retry sign-out or sign in again here.';

  const show = (next: View, message: string) => {
    view = next;
    const signedIn = next === 'signed-in';
    status.textContent = message;
    form.hidden = signedIn || next === 'signing-out';
    logout.hidden = next === 'signed-out';
    logout.disabled = next === 'signing-out' || submit.disabled;
    logout.textContent = next === 'locked' ? 'Retry sign-out' : 'Sign out';
    showCalendar(signedIn);
    showPlanner(signedIn);
    showFocusTimer(signedIn);
    showQuickReview(signedIn);
    showCanvas(signedIn);
    showGoals(signedIn);
    showInbox(signedIn);
    showActivity(signedIn);
    showCanvasToday(signedIn);
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.hidden || submit.disabled) return;
    explicitAction = true;
    const wasLocked = view === 'locked';
    const handoff = heading !== null && form.contains(document.activeElement);
    if (handoff) heading.focus();
    submit.disabled = true;
    logout.disabled = true;
    const token = input.value.trim();
    input.value = '';
    const signInFailed = (message: string) => {
      if (wasLocked) show('locked', message + ' ' + unconfirmed);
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
    }
  });
  logout.addEventListener('click', async () => {
    if (logout.disabled || logout.hidden) return;
    explicitAction = true;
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

  try {
    const response = await fetch('/api/owner/session', { cache: 'no-store' });
    if (explicitAction) return;
    if (!response.ok) {
      status.textContent = 'Owner sign-in is not configured or is unavailable.';
      return;
    }
    const state: { authenticated: boolean } = await response.json();
    if (explicitAction) return;
    if (state.authenticated) show('signed-in', 'Signed in as the owner.');
    else show('signed-out', 'Sign in with your deployment’s access token.');
  } catch {
    if (!explicitAction) status.textContent = 'Unable to contact the Worker.';
  }
}

void ownerAccess();

if (window.isSecureContext && 'serviceWorker' in navigator) {
  // Sign-in and the local planner stay usable if this optional registration fails.
  void navigator.serviceWorker.register('/symind-sw.js', { updateViaCache: 'none' }).catch(() => {});
}
