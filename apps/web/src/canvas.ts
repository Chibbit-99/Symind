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

  let cycle = 0;
  const setBusy = (busy: boolean) => { remove.disabled = busy; save.disabled = busy; };
  const refresh = async (attempt: number, message?: string) => {
    const response = await fetch(path, { cache: 'no-store' });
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
  const update = async (value: { action: 'save'; url: string } | { action: 'remove' }) => {
    if (panel.hidden || save.disabled) return;
    const attempt = ++cycle;
    setBusy(true);
    goalNext.hidden = true;
    status.textContent = 'Updating Canvas settings…';
    try {
      const response = await fetch(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
      });
      if (cycle !== attempt) return;
      if (!response.ok) throw new Error(response.status === 400 ?
        'Use the HTTPS calendar feed link from this deployment’s approved Canvas school.' :
        'Canvas settings could not be updated. Sign in again if your session expired.');
      document.dispatchEvent(new Event('symind-canvas-settings'));
      await refresh(attempt, value.action === 'save' ?
        'Private feed saved. Manage automatic checks in Goals.' :
        'Canvas disconnected. Synced deadlines were cleared from Today. Previous Inbox notices are kept. ' +
        'The saved link was removed, any active Canvas schedule was paused, and recent Activity remains.');
    } catch (error) {
      if (cycle === attempt) status.textContent = error instanceof Error ? error.message : 'Canvas settings unavailable.';
    } finally {
      if (cycle === attempt) setBusy(false);
    }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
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
    const attempt = ++cycle;
    panel.hidden = !visible;
    status.textContent = visible ? 'Checking Canvas settings…' : '';
    form.hidden = true;
    remove.hidden = true;
    disconnectHelp.hidden = true;
    goalNext.hidden = true;
    input.value = '';
    setBusy(true);
    if (!visible) return;
    void refresh(attempt).catch(() => {
      if (cycle === attempt) status.textContent = 'Canvas settings unavailable.';
    }).finally(() => {
      if (cycle === attempt) setBusy(false);
    });
  };
}
