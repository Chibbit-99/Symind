const path = '/api/owner/goals/school-day';
type Goal = { localTime: string; timeZone: string; status: 'active' | 'paused'; nextRunAt: number | null };
type State = { sourceReady: boolean; dispatchEnabled: boolean; goal: Goal | null };

export function wireGoals() {
  const panel = document.getElementById('school-goal');
  const form = document.querySelector<HTMLFormElement>('#school-goal-form');
  const fields = form?.querySelector('fieldset');
  const localTime = form?.querySelector<HTMLInputElement>('#goal-time');
  const timeZone = form?.querySelector<HTMLInputElement>('#goal-zone');
  const status = document.getElementById('goal-status');
  const pause = document.querySelector<HTMLButtonElement>('#goal-pause');
  if (!panel || !form || !fields || !localTime || !timeZone || !status || !pause) return (_show: boolean) => {};
  let version = 0;
  let pending = false;
  let last: State | null = null;
  const reflect = () => {
    fields.disabled = pending || !last?.sourceReady;
    pause.disabled = pending;
    pause.hidden = last?.goal?.status !== 'active';
  };
  const draw = (state: State) => {
    last = state;
    localTime.value = state.goal?.localTime ?? '08:00';
    timeZone.value = state.goal?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const goal = state.goal;
    status.textContent = !state.sourceReady ? 'Save an approved Canvas feed first.' :
      goal?.status === 'paused' ? 'Schedule paused.' :
      goal?.nextRunAt ? `Schedule saved. Next planned check: ${new Intl.DateTimeFormat(undefined,
        { dateStyle: 'medium', timeStyle: 'short', timeZone: goal.timeZone }).format(new Date(goal.nextRunAt))} (${goal.timeZone}).` :
      'No weekday schedule is saved.';
    if (!state.dispatchEnabled) status.textContent += ' Automatic runs are not enabled yet.';
    reflect();
  };
  const request = async (change?: { action: 'pause' } | { action: 'save'; localTime: string; timeZone: string }) => {
    if (panel.hidden || (change && pending)) return;
    const ticket = ++version;
    pending = true;
    reflect();
    try {
      const response = await fetch(path, change ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
      } : { cache: 'no-store' });
      if (!response.ok) throw new Error(response.status === 400 ? 'Use a valid time and time zone, such as Australia/Sydney.' :
        response.status === 409 ? 'Save an approved Canvas feed first.' : 'Goal settings are unavailable.');
      const state: State = await response.json();
      if (ticket === version) {
        draw(state);
        if (change) document.dispatchEvent(new Event('symind-goal-settings'));
      }
    } catch (error) {
      if (ticket === version) status.textContent = error instanceof Error ? error.message : 'Goal settings are unavailable.';
    } finally {
      if (ticket === version) { pending = false; reflect(); }
    }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    void request({ action: 'save', localTime: localTime.value, timeZone: timeZone.value.trim() });
  });
  pause.addEventListener('click', () => { void request({ action: 'pause' }); });
  document.addEventListener('symind-canvas-settings', () => { void request(); });
  return (show: boolean) => {
    version++;
    panel.hidden = !show;
    pending = false;
    last = null;
    status.textContent = show ? 'Checking goal settings…' : '';
    form.reset();
    reflect();
    if (show) void request();
  };
}
