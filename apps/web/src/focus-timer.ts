export const DEFAULT_FOCUS_MINUTES = 25;
export const MAX_FOCUS_MINUTES = 120;
export const DEFAULT_BREAK_MINUTES = 5;
export const MAX_BREAK_MINUTES = 30;
const minuteMs = 60_000;
const FOCUS_EXTENSION_MINUTES = 5;
const QUICK_FOCUS_DURATIONS = [5, 15, DEFAULT_FOCUS_MINUTES] as const;

type FocusPhase = 'ready' | 'running' | 'paused' | 'complete';
type TimerKind = 'focus' | 'break';
type FocusState = { phase: FocusPhase; remainingMs: number; minutes: number };
const canEndFocusEarly = (kind: TimerKind, state: FocusState) =>
  kind === 'focus' && (state.phase === 'running' || state.phase === 'paused');
const canExtendFocus = (kind: TimerKind, state: FocusState) =>
  canEndFocusEarly(kind, state) && state.minutes + FOCUS_EXTENSION_MINUTES <= MAX_FOCUS_MINUTES;

export function createFocusTimer(now: () => number) {
  let kind: TimerKind = 'focus';
  let focusMinutes = DEFAULT_FOCUS_MINUTES;
  let minutes = focusMinutes;
  let remainingMs = minutes * minuteMs;
  let deadline: number | null = null;
  let phase: FocusPhase = 'ready';
  let endedEarly = false;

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

  function reset(nextMinutes = focusMinutes) {
    if (!Number.isInteger(nextMinutes) || nextMinutes < 1 || nextMinutes > MAX_FOCUS_MINUTES) {
      throw new Error('Choose a whole number from 1 to 120 minutes.');
    }
    kind = 'focus';
    focusMinutes = nextMinutes;
    minutes = focusMinutes;
    remainingMs = minutes * minuteMs;
    deadline = null;
    phase = 'ready';
    endedEarly = false;
  }

  return {
    snapshot: () => read(now()),
    kind: () => kind,
    reset,
    chooseQuickDuration(nextMinutes: number) {
      if (!QUICK_FOCUS_DURATIONS.some(duration => duration === nextMinutes)) return false;
      const current = read(now());
      if (current.phase === 'running' || current.phase === 'paused') return false;
      reset(nextMinutes);
      return true;
    },
    extendFocus() {
      // Read the deadline even when the display has not yet caught up to expiry.
      if (!canExtendFocus(kind, read(now()))) return false;
      const addedMs = FOCUS_EXTENSION_MINUTES * minuteMs;
      minutes += FOCUS_EXTENSION_MINUTES;
      remainingMs += addedMs;
      if (deadline !== null) deadline += addedMs;
      return true;
    },
    endedFocusEarly: () => endedEarly,
    endFocusEarly() {
      if (!canEndFocusEarly(kind, read(now()))) return false;
      remainingMs = 0;
      deadline = null;
      phase = 'complete';
      endedEarly = true;
      return true;
    },
    startBreak(nextMinutes: number) {
      const at = now();
      if (kind !== 'focus' || read(at).phase !== 'complete') return false;
      if (!Number.isInteger(nextMinutes) || nextMinutes < 1 || nextMinutes > MAX_BREAK_MINUTES) {
        throw new Error('Choose a whole number from 1 to 30 minutes.');
      }
      kind = 'break';
      endedEarly = false;
      minutes = nextMinutes;
      remainingMs = minutes * minuteMs;
      deadline = at + remainingMs;
      phase = 'running';
      return true;
    },
    start() {
      const at = now();
      const snapshot = read(at);
      if (snapshot.phase === 'running') return;
      if (snapshot.phase === 'complete') {
        reset();
      }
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
  const breakForm = panel?.querySelector<HTMLFormElement>('#focus-break-controls');
  const breakMinutes = breakForm?.querySelector<HTMLInputElement>('#focus-break-minutes');
  const time = panel?.querySelector<HTMLElement>('#focus-time');
  const status = panel?.querySelector<HTMLElement>('#focus-status');
  const receipt = document.getElementById('desk-focus-receipt');
  if (!panel || !form || !minutes || !start || !pause || !reset || !breakForm || !breakMinutes || !time || !status) {
    return { show: (_visible: boolean) => {}, prepareDuration: (_duration: number) => false };
  }

  const timer = createFocusTimer(() => performance.now());
  const preventRepeatedActivation = (event: KeyboardEvent) => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  };
  const extend = document.createElement('button');
  extend.type = 'button';
  extend.textContent = 'Add 5 minutes';
  extend.hidden = true;
  extend.disabled = true;
  reset.before(extend);
  let endFocus: HTMLButtonElement | undefined;
  const quickDurations = document.createElement('div');
  quickDurations.className = 'draft-controls';
  quickDurations.setAttribute('role', 'group');
  quickDurations.setAttribute('aria-label', 'Quick focus durations');
  const durationButtons = QUICK_FOCUS_DURATIONS.map(duration => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `${duration} min`;
    button.addEventListener('click', () => {
      if (button.disabled || quickDurations.closest('[hidden], [inert]') ||
          document.visibilityState !== 'visible' || !quickDurations.contains(button) ||
          !timer.chooseQuickDuration(duration)) return;
      minutes.value = String(duration);
      draw();
    });
    quickDurations.append(button);
    return { button, duration };
  });
  minutes.after(quickDurations);
  const drawDurationButtons = (disabled: boolean) => {
    const value = minutes.valueAsNumber;
    const unavailable = panel.hidden || disabled;
    for (const { button, duration } of durationButtons) {
      if (button.disabled !== unavailable) button.disabled = unavailable;
      const pressed = String(value === duration);
      if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
    }
  };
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
    const resting = timer.kind() === 'break';
    const focusedControl = document.activeElement;
    const seconds = Math.ceil(state.remainingMs / 1000);
    const clock = [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
    time.textContent = clock;
    if (receipt) {
      const summary = panel.hidden || state.phase === 'ready' ? '' : complete
        ? resting ? 'Break complete' : timer.endedFocusEarly() ? 'Focus ended early' : 'Focus complete'
        : `${resting ? 'Break' : 'Focus'} ${paused ? 'paused' : 'running'} · ${clock} left`;
      if (receipt.textContent !== summary) receipt.textContent = summary;
      if (receipt.hidden !== !summary) receipt.hidden = !summary;
    }
    const timerLabel = resting ? 'Break time remaining' : 'Time remaining';
    if (time.getAttribute('aria-label') !== timerLabel) time.setAttribute('aria-label', timerLabel);
    minutes.disabled = running || paused;
    drawDurationButtons(minutes.disabled);
    start.disabled = running;
    start.textContent = paused
      ? (resting ? 'Resume break timer' : 'Resume focus timer')
      : complete || resting ? 'Start another focus session' : 'Start focus timer';
    pause.disabled = !running;
    pause.textContent = resting ? 'Pause break timer' : 'Pause focus timer';
    reset.textContent = resting ? 'Reset to focus timer' : 'Reset focus timer';
    breakForm.hidden = panel.hidden || !complete || resting;
    extend.hidden = panel.hidden || !canExtendFocus(timer.kind(), state);
    extend.disabled = extend.hidden;
    const priorEnd = endFocus;
    const showEnd = !panel.hidden && canEndFocusEarly(timer.kind(), state);
    if (!showEnd) {
      endFocus?.remove();
      endFocus = undefined;
    } else if (!endFocus) {
      // A finished or locked session retires its control rather than reusing it on restart.
      const finish = document.createElement('button');
      finish.type = 'button';
      finish.textContent = 'End focus early';
      finish.addEventListener('keydown', preventRepeatedActivation);
      finish.addEventListener('click', event => {
        if (!event.isTrusted || endFocus !== finish || !form.contains(finish) || finish.closest('[hidden], [inert]') ||
            document.visibilityState !== 'visible') return;
        timer.endFocusEarly();
        draw();
      });
      endFocus = finish;
      reset.after(finish);
    }
    if (!panel.hidden) {
      if (focusedControl === priorEnd && !showEnd) start.focus();
      else if (focusedControl === extend && extend.hidden) (running ? pause : start).focus();
      else if (focusedControl === pause && pause.disabled) start.focus();
      else if ((focusedControl === start && start.disabled) ||
          (breakForm.hidden && breakForm.contains(focusedControl))) {
        (running ? pause : start).focus();
      }
    }
    const announcement = complete
      ? resting ? 'Break complete.' : timer.endedFocusEarly() ? 'Focus ended early.' : 'Focus session complete.'
      : '';
    if (status.textContent !== announcement) status.textContent = announcement;
    // Stop display updates on hidden tabs. On return, derive elapsed time
    // from the clock, not from how often a browser happened to run a callback.
    if (running && !panel.hidden && !document.hidden) {
      tick = window.setTimeout(draw, Math.ceil(state.remainingMs % 1000) || 1000);
    }
  };

  minutes.addEventListener('input', () => {
    if (panel.hidden || minutes.disabled) return;
    if (!minutes.validity.valid) { drawDurationButtons(false); return; }
    timer.reset(minutes.valueAsNumber);
    draw();
  });
  // Ending a session moves keyboard focus here; held Enter must not start a new one.
  start.addEventListener('keydown', preventRepeatedActivation);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || start.disabled || !minutes.validity.valid) return;
    const startedFromMinutes = document.activeElement === minutes;
    if (timer.snapshot().phase !== 'paused') timer.reset(minutes.valueAsNumber);
    timer.start();
    draw();
    if (startedFromMinutes && !pause.disabled) pause.focus();
  });
  breakForm.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || breakForm.hidden || !breakMinutes.validity.valid) return;
    if (timer.startBreak(breakMinutes.valueAsNumber)) draw();
  });
  pause.addEventListener('click', () => {
    if (panel.hidden) return;
    timer.pause();
    draw();
  });
  extend.addEventListener('click', event => {
    if (!event.isTrusted || extend.disabled || extend.closest('[hidden], [inert]') || !form.contains(extend) ||
        document.visibilityState !== 'visible') return;
    timer.extendFocus();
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

  const show = (visible: boolean) => {
    if (!visible) {
      panel.hidden = true;
      timer.reset(DEFAULT_FOCUS_MINUTES);
      minutes.value = String(DEFAULT_FOCUS_MINUTES);
      breakMinutes.value = String(DEFAULT_BREAK_MINUTES);
    } else {
      panel.hidden = false;
    }
    draw();
  };

  return {
    show,
    prepareDuration(duration: number) {
      if (panel.hidden || document.visibilityState !== 'visible' || timer.snapshot().phase !== 'ready' ||
        !Number.isInteger(duration) || duration < 1 || duration > MAX_FOCUS_MINUTES) return false;
      timer.reset(duration);
      minutes.value = String(duration);
      draw();
      minutes.focus();
      return true;
    },
  };
}
