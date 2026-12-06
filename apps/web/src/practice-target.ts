export type PracticeTarget = Readonly<{ title: string; target: number; completed: number }>;

export function parsePracticeTarget(rawTitle: string, repetitions: string): PracticeTarget | null {
  const title = rawTitle.trim();
  if (!title || rawTitle.length > 120 || /\p{Cc}/u.test(rawTitle) ||
    !/^(?:[1-9]|[12][0-9]|30)$/.test(repetitions)) return null;
  return { title, target: Number(repetitions), completed: 0 };
}

export function stepPracticeTarget(target: PracticeTarget, delta: -1 | 1): PracticeTarget {
  const completed = Math.max(0, Math.min(target.target, target.completed + delta));
  return completed === target.completed ? target : { ...target, completed };
}

export function wirePracticeTarget() {
  const panel = document.getElementById('practice-target');
  const form = document.querySelector<HTMLFormElement>('#practice-target-form');
  const title = form?.querySelector<HTMLInputElement>('#practice-target-title');
  const count = form?.querySelector<HTMLInputElement>('#practice-target-count');
  const active = document.getElementById('practice-target-active');
  const label = document.getElementById('practice-target-label');
  const meter = document.querySelector<HTMLProgressElement>('#practice-target-progress');
  const status = document.getElementById('practice-target-status');
  const controls = document.getElementById('practice-target-controls');
  const add = document.querySelector<HTMLButtonElement>('#practice-target-add');
  const undo = document.querySelector<HTMLButtonElement>('#practice-target-undo');
  const clear = document.querySelector<HTMLButtonElement>('#practice-target-clear');
  if (!panel || !form || !title || !count || !active || !label || !meter || !status || !controls || !add || !undo || !clear) {
    return (_shown: boolean) => {};
  }

  let target: PracticeTarget | null = null;
  let repeat: HTMLButtonElement | undefined;
  const allowed = () => !panel.hidden;
  const clearRepeat = () => {
    repeat?.remove();
    repeat = undefined;
  };
  const reset = () => {
    target = null;
    clearRepeat();
    form.reset();
    form.hidden = false;
    active.hidden = true;
    label.textContent = '';
    status.textContent = '';
    meter.value = 0;
    meter.max = 1;
    add.disabled = true;
    undo.disabled = true;
  };

  const reflect = (current: PracticeTarget): void => {
    clearRepeat();
    const complete = current.completed === current.target;
    label.textContent = current.title;
    meter.max = current.target;
    meter.value = current.completed;
    status.textContent = `${current.completed} of ${current.target} repetitions recorded.` + (complete ? ' Target reached.' : '');
    add.disabled = complete;
    undo.disabled = current.completed === 0;
    if (!complete) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Repeat this target';
    button.addEventListener('click', () => {
      if (!allowed() || active.hidden || document.visibilityState !== 'visible' || target !== current ||
          repeat !== button || button.parentElement !== controls || !button.isConnected) return;
      target = { ...current, completed: 0 };
      reflect(target);
      add.focus();
    });
    repeat = button;
    controls.append(button);
  };

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!allowed() || target) return;
    target = parsePracticeTarget(title.value, count.value);
    if (!target) {
      status.textContent = 'Enter a short activity and a whole target of 1 to 30.';
      return;
    }
    form.reset();
    form.hidden = true;
    active.hidden = false;
    reflect(target);
    add.focus();
  });

  const progress = (delta: -1 | 1) => {
    if (!allowed() || !target || active.hidden) return;
    const focused = document.activeElement;
    const changed = stepPracticeTarget(target, delta);
    if (changed === target) return;
    target = changed;
    reflect(target);
    if (focused === add && add.disabled) undo.focus();
    if (focused === undo && undo.disabled) add.focus();
  };
  add.addEventListener('click', () => progress(1));
  undo.addEventListener('click', () => progress(-1));
  clear.addEventListener('click', () => {
    if (!allowed()) return;
    reset();
    title.focus();
  });
  window.addEventListener('pagehide', reset);

  return (shown: boolean) => {
    panel.hidden = !shown;
    if (!shown) reset();
  };
}
