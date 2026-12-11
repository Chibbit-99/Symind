const path = '/api/owner/connections/canvas';

export function wireCanvasConnection() {
  const panel = document.getElementById('canvas-connection');
  const status = document.getElementById('canvas-status');
  const form = document.querySelector<HTMLFormElement>('#canvas-form');
  const input = document.querySelector<HTMLInputElement>('#canvas-url');
  const remove = document.querySelector<HTMLButtonElement>('#canvas-remove');
  const disconnectHelp = document.getElementById('canvas-disconnect-help');
  const goalNext = document.getElementById('canvas-goal-next');
  const save = form?.querySelector('button');
  if (!panel || !status || !form || !input || !remove || !disconnectHelp || !goalNext || !save) return (_visible: boolean) => {};

  const retry = document.createElement('button');
  retry.id = 'canvas-settings-retry';
  retry.type = 'button';
  const retryLabel = 'Retry loading Canvas settings';
  const checkLabel = 'Check saved Canvas settings';
  retry.textContent = retryLabel;
  retry.setAttribute('aria-describedby', status.id);
  retry.hidden = true;
  status.tabIndex = -1;
  status.after(retry);
  const sessionEnded = new Error('Your session has ended. Reload and sign in to see Canvas settings.');
  let cycle = 0;
  let reading: AbortController | null = null;
  let confirmedReceipt: string | null = null;
  const setBusy = (busy: boolean) => { remove.disabled = busy; save.disabled = busy; };
  const hideSettings = () => {
    form.hidden = true;
    remove.hidden = true;
    disconnectHelp.hidden = true;
    goalNext.hidden = true;
  };
  const showReadFailure = (error: unknown) => {
    if (error === sessionEnded) {
      status.textContent = confirmedReceipt ? confirmedReceipt + ' ' + sessionEnded.message : sessionEnded.message;
      return false;
    }
    status.textContent = confirmedReceipt
      ? confirmedReceipt + ' Current settings are unavailable. Check saved settings before making another change.'
      : 'Canvas settings unavailable.';
    retry.textContent = confirmedReceipt ? checkLabel : retryLabel;
    retry.hidden = false;
    return true;
  };
  const refresh = async (attempt: number, message?: string, signal?: AbortSignal) => {
    const response = await fetch(path, { cache: 'no-store', signal });
    if (response.status === 401) throw sessionEnded;
    if (!response.ok) throw new Error('Canvas settings unavailable.');
    const state: { available: boolean; saved: boolean; ready: boolean } = await response.json();
    if (cycle !== attempt) return;
    form.hidden = !state.available;
    remove.hidden = !state.saved;
    disconnectHelp.hidden = !state.saved;
    goalNext.hidden = !(state.available === true && state.saved === true && state.ready === true);
    status.textContent = message ?? (state.ready ? 'Private feed saved. Manage automatic checks in Goals.' :
      state.saved ? 'The saved feed must be re-entered or disconnected after a configuration change.' :
      state.available ? 'No private feed is saved.' : 'Canvas is not configured for this deployment.');
  };
  const load = async () => {
    if (panel.hidden || reading) return;
    const attempt = ++cycle;
    const task = new AbortController();
    reading = task;
    retry.setAttribute('aria-disabled', 'true');
    setBusy(true);
    status.textContent = 'Checking Canvas settings…';
    const hideRetry = () => {
      if (!retry.hidden && document.activeElement === retry && document.visibilityState === 'visible') status.focus();
      retry.hidden = true;
    };
    try {
      await refresh(attempt, undefined, task.signal);
      if (reading !== task) return;
      confirmedReceipt = null;
      setBusy(false);
      hideRetry();
    } catch (error) {
      if (reading !== task) return;
      if (!showReadFailure(error)) hideRetry();
    } finally {
      if (reading === task) {
        reading = null;
        retry.removeAttribute('aria-disabled');
      }
    }
  };
  retry.addEventListener('click', event => {
    if (!event.isTrusted || retry.hidden || retry.closest('[hidden], [inert]') ||
        !panel.contains(retry) || document.visibilityState !== 'visible') return;
    void load();
  });
  const update = async (value: { action: 'save'; url: string } | { action: 'remove' }) => {
    if (panel.hidden || save.disabled) return;
    const attempt = ++cycle;
    setBusy(true);
    goalNext.hidden = true;
    status.textContent = 'Updating Canvas settings…';
    let acknowledged = false;
    try {
      const response = await fetch(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
      });
      if (cycle !== attempt) return;
      if (!response.ok) throw new Error(response.status === 400 ?
        'Use the HTTPS calendar feed link from this deployment’s approved Canvas school.' :
        'Canvas settings could not be updated. Sign in again if your session expired.');
      const receipt: unknown = await response.json().catch(() => null);
      if (cycle !== attempt) return;
      acknowledged = response.status === 200 && receipt !== null && typeof receipt === 'object' &&
        'saved' in receipt && receipt.saved === (value.action === 'save');
      document.dispatchEvent(new Event('symind-canvas-settings'));
      await refresh(attempt, value.action === 'save' ?
        'Private feed saved. Manage automatic checks in Goals.' :
        'Canvas disconnected. Synced deadlines were cleared from Today. Previous Inbox notices are kept. ' +
        'The saved link was removed, any active Canvas schedule was paused, and recent Activity remains.');
    } catch (error) {
      if (cycle !== attempt) return;
      if (acknowledged) {
        confirmedReceipt = value.action === 'save' ? 'Symind confirmed the feed save.' : 'Symind confirmed the disconnect.';
        hideSettings();
        showReadFailure(error);
      } else status.textContent = error instanceof Error ? error.message : 'Canvas settings unavailable.';
    } finally {
      if (cycle === attempt && !confirmedReceipt) setBusy(false);
    }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || form.hidden || save.disabled) return;
    const url = input.value.trim();
    input.value = '';
    void update({ action: 'save', url });
  });
  remove.addEventListener('click', () => {
    if (panel.hidden || remove.hidden || remove.disabled) return;
    const effects = disconnectHelp.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    if (window.confirm(`Disconnect Canvas from Symind?\n\n${effects}\n\nCancel keeps the connection.`)) {
      void update({ action: 'remove' });
    }
  });

  return (visible: boolean) => {
    ++cycle;
    reading?.abort();
    reading = null;
    confirmedReceipt = null;
    retry.textContent = retryLabel;
    retry.hidden = true;
    retry.removeAttribute('aria-disabled');
    panel.hidden = !visible;
    status.textContent = visible ? 'Checking Canvas settings…' : '';
    hideSettings();
    input.value = '';
    setBusy(true);
    if (visible) void load();
  };
}
