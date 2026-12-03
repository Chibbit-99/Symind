export const DEFAULT_FOCUS_MINUTES = 25;
export const MAX_FOCUS_MINUTES = 120;
const minuteMs = 60_000;

type FocusPhase = 'ready' | 'running' | 'paused' | 'complete';
type FocusState = { phase: FocusPhase; remainingMs: number; minutes: number };

export function createFocusTimer(now: () => number) {
  let minutes = DEFAULT_FOCUS_MINUTES;
  let remainingMs = minutes * minuteMs;
  let deadline: number | null = null;
  let phase: FocusPhase = 'ready';

  const read = (at: number): FocusState => {
    if (deadline !== null) {
      remainingMs = Math.max(0, deadline - at);
      if (!remainingMs) {
        phase = 'complete';
        deadline = null;
      }
    }
    return { phase, remainingMs, minutes };
  };

  return {
    snapshot: () => read(now()),
    reset(nextMinutes = minutes) {
      if (!Number.isInteger(nextMinutes) || nextMinutes < 1 || nextMinutes > MAX_FOCUS_MINUTES) {
        throw new Error('Choose a whole number from 1 to 120 minutes.');
      }
      minutes = nextMinutes;
      remainingMs = minutes * minuteMs;
      deadline = null;
      phase = 'ready';
    },
    start() {
      const at = now();
      const snapshot = read(at);
      if (snapshot.phase === 'running') return;
      if (snapshot.phase === 'complete') remainingMs = minutes * minuteMs;
      deadline = at + remainingMs;
      phase = 'running';
    },
    pause() {
      if (read(now()).phase !== 'running') return;
      deadline = null;
      phase = 'paused';
    },
  };
}

export function wireFocusTimer() {
  const panel = document.getElementById('focus-timer');
  const form = panel?.querySelector<HTMLFormElement>('form');
  const minutes = form?.querySelector<HTMLInputElement>('#focus-minutes');
  const start = form?.querySelector<HTMLButtonElement>('#focus-start');
  const pause = form?.querySelector<HTMLButtonElement>('#focus-pause');
  const reset = form?.querySelector<HTMLButtonElement>('#focus-reset');
  const time = panel?.querySelector<HTMLElement>('#focus-time');
  const status = panel?.querySelector<HTMLElement>('#focus-status');
  if (!panel || !form || !minutes || !start || !pause || !reset || !time || !status) return (_visible: boolean) => {};

  const timer = createFocusTimer(() => performance.now());
  let tick: number | null = null;
  const cancelTick = () => {
    if (tick !== null) window.clearTimeout(tick);
    tick = null;
  };
  const draw = () => {
    cancelTick();
    const state = timer.snapshot();
    const running = state.phase === 'running';
    const paused = state.phase === 'paused';
    const complete = state.phase === 'complete';
    const seconds = Math.ceil(state.remainingMs / 1000);
    time.textContent = [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
    minutes.disabled = running || paused;
    start.disabled = running;
    start.textContent = paused ? 'Resume focus timer' : complete ? 'Start another focus session' : 'Start focus timer';
    pause.disabled = !running;
    const announcement = complete ? 'Focus session complete.' : '';
    if (status.textContent !== announcement) status.textContent = announcement;
    // Stop display updates on hidden tabs. On return, derive elapsed time
    // from the clock, not from how often a browser happened to run a callback.
    if (running && !panel.hidden && !document.hidden) {
      tick = window.setTimeout(draw, Math.ceil(state.remainingMs % 1000) || 1000);
    }
  };

  minutes.addEventListener('input', () => {
    if (panel.hidden || minutes.disabled || !minutes.validity.valid) return;
    timer.reset(minutes.valueAsNumber);
    draw();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || start.disabled || !minutes.validity.valid) return;
    if (timer.snapshot().phase !== 'paused') timer.reset(minutes.valueAsNumber);
    timer.start();
    draw();
  });
  pause.addEventListener('click', () => {
    if (panel.hidden) return;
    timer.pause();
    draw();
  });
  reset.addEventListener('click', () => {
    if (panel.hidden) return;
    timer.reset();
    minutes.value = String(timer.snapshot().minutes);
    draw();
  });
  document.addEventListener('visibilitychange', () => {
    if (!panel.hidden) draw();
  });

  return (visible: boolean) => {
    if (!visible) {
      panel.hidden = true;
      timer.reset(DEFAULT_FOCUS_MINUTES);
      minutes.value = String(DEFAULT_FOCUS_MINUTES);
    } else {
      panel.hidden = false;
    }
    draw();
  };
}
