export type PracticeTarget = Readonly<{ title: string; target: number; completed: number; earlierRounds: number }>;

const repetitionCount = (value: string) => /^(?:[1-9]|[12][0-9]|30)$/.test(value) ? Number(value) : null;

export function parsePracticeTarget(rawTitle: string, repetitions: string): PracticeTarget | null {
  const title = rawTitle.trim();
  const target = repetitionCount(repetitions);
  if (!title || rawTitle.length > 120 || /\p{Cc}/u.test(rawTitle) || target === null) return null;
  return { title, target, completed: 0, earlierRounds: 0 };
}

export function changePracticeTargetCount(current: PracticeTarget, repetitions: string): PracticeTarget | null {
  const count = repetitionCount(repetitions);
  if (count === null || count < current.completed) return null;
  return count === current.target ? current : { ...current, target: count };
}

export function stepPracticeTarget(target: PracticeTarget, delta: -1 | 1): PracticeTarget {
  const completed = Math.max(0, Math.min(target.target, target.completed + delta));
  return completed === target.completed ? target : { ...target, completed };
}

export function completedPracticeRounds(current: PracticeTarget): number {
  return current.earlierRounds + (current.completed === current.target ? 1 : 0);
}

export function repeatPracticeTarget(current: PracticeTarget): PracticeTarget | null {
  if (current.completed !== current.target) return null;
  return { ...current, earlierRounds: completedPracticeRounds(current), completed: 0 };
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
  const rounds = document.getElementById('practice-target-rounds');
  const controls = document.getElementById('practice-target-controls');
  const add = document.querySelector<HTMLButtonElement>('#practice-target-add');
  const undo = document.querySelector<HTMLButtonElement>('#practice-target-undo');
  const clear = document.querySelector<HTMLButtonElement>('#practice-target-clear');
  const edit = document.querySelector<HTMLButtonElement>('#practice-target-edit');
  const adjust = document.querySelector<HTMLFormElement>('#practice-target-adjust-form');
  const adjustment = adjust?.querySelector<HTMLInputElement>('#practice-target-adjust-count');
  const adjustmentError = adjust?.querySelector('#practice-target-adjust-error');
  const cancel = adjust?.querySelector('#practice-target-adjust-cancel');
  if (!panel || !form || !title || !count || !active || !label || !meter || !status || !rounds || !controls || !add || !undo ||
      !clear || !edit || !adjust || !adjustment || !adjustmentError || !cancel) {
    return (_shown: boolean) => {};
  }

  let target: PracticeTarget | null = null;
  let repeat: HTMLButtonElement | undefined;
  let editing: PracticeTarget | null = null;
  const allowed = () => !panel.hidden;
  const clearAdjustmentError = () => {
    adjustment.removeAttribute('aria-invalid');
    adjustmentError.textContent = '';
  };
  const closeAdjustment = () => {
    editing = null;
    adjust.hidden = true;
    adjustment.value = '';
    adjustment.min = '1';
    clearAdjustmentError();
    edit.setAttribute('aria-expanded', 'false');
    edit.disabled = false;
  };
  const canAdjust = () => editing !== null && editing === target && allowed() && !active.hidden && !adjust.hidden &&
    adjust.isConnected && document.visibilityState === 'visible';
  const clearRepeat = () => {
    repeat?.remove();
    repeat = undefined;
  };
  const reset = () => {
    target = null;
    closeAdjustment();
    clearRepeat();
    form.reset();
    form.hidden = false;
    active.hidden = true;
    label.textContent = '';
    status.textContent = '';
    rounds.textContent = '';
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
    const summary = 'Completed rounds in this tab: ' + completedPracticeRounds(current) + '.';
    if (rounds.textContent !== summary) rounds.textContent = summary;
    status.textContent = `${current.completed} of ${current.target} repetitions recorded.` + (complete ? ' Target reached.' : '');
    add.disabled = complete;
    undo.disabled = current.completed === 0;
    if (!complete) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Repeat this target';
    button.addEventListener('click', () => {
      if (!allowed() || active.hidden || editing || document.visibilityState !== 'visible' || target !== current ||
          repeat !== button || button.parentElement !== controls || !button.isConnected) return;
      const next = repeatPracticeTarget(current);
      if (!next) return;
      target = next;
      reflect(next);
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

  edit.addEventListener('click', event => {
    if (!event.isTrusted || !allowed() || !target || active.hidden || editing || edit.disabled ||
        document.visibilityState !== 'visible') return;
    editing = target;
    adjustment.min = String(Math.max(1, target.completed));
    adjustment.value = String(target.target);
    adjust.hidden = false;
    edit.setAttribute('aria-expanded', 'true');
    edit.disabled = true;
    add.disabled = true;
    undo.disabled = true;
    if (repeat) repeat.disabled = true;
    adjustment.focus();
  });
  adjustment.addEventListener('input', () => { if (canAdjust()) clearAdjustmentError(); });
  const finishAdjustment = (current: PracticeTarget) => {
    closeAdjustment();
    target = current;
    reflect(current);
    edit.focus();
  };
  cancel.addEventListener('click', event => {
    if (event.isTrusted && canAdjust() && editing) finishAdjustment(editing);
  });
  adjust.addEventListener('submit', event => {
    event.preventDefault();
    if (!event.isTrusted || !canAdjust() || !editing) return;
    const next = changePracticeTargetCount(editing, adjustment.value);
    if (!next) {
      adjustment.setAttribute('aria-invalid', 'true');
      adjustmentError.textContent = 'Enter a whole target from ' + adjustment.min + ' to 30. Recorded repetitions will not change.';
      adjustment.focus();
      return;
    }
    finishAdjustment(next);
  });

  const progress = (delta: -1 | 1) => {
    if (!allowed() || !target || active.hidden || editing) return;
    const focused = document.activeElement;
    const changed = stepPracticeTarget(target, delta);
    if (changed === target) return;
    target = changed;
    reflect(target);
    if (focused === add && add.disabled) undo.focus();
    if (focused === undo && undo.disabled) add.focus();
  };
  controls.addEventListener('keydown', event => {
    // One physical key press records one action even when focus moves to
    // another counter button at the zero or target boundary.
    if (event.repeat && (event.key === 'Enter' || event.key === ' ') &&
        (event.target === add || event.target === undo || event.target === repeat)) event.preventDefault();
  });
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
