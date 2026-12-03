import { localDay, openDraftStore, tasksForView } from './planner-store.ts';
import type { DraftChange, DraftTask, StudyHours } from './planner-store.ts';

type PlannerStore = Awaited<ReturnType<typeof openDraftStore>>;

function wireStudyHours(panel: HTMLElement) {
  const form = panel.querySelector<HTMLFormElement>('#study-hours-form');
  const fieldset = form?.querySelector('fieldset');
  const start = form?.querySelector<HTMLInputElement>('[name=start]');
  const end = form?.querySelector<HTMLInputElement>('[name=end]');
  const clear = form?.querySelector<HTMLButtonElement>('#study-hours-clear');
  const status = form?.querySelector<HTMLElement>('#study-hours-status');
  if (!form || !fieldset || !start || !end || !clear || !status) return null;
  let db: PlannerStore | null = null;
  let saved: StudyHours | null = null;
  let session = 0;

  const draw = (value: StudyHours | null) => {
    saved = value;
    start.value = value?.start ?? '';
    end.value = value?.end ?? '';
    clear.disabled = value === null;
  };

  const apply = async (value: StudyHours | null) => {
    if (!db || fieldset.disabled || panel.hidden) return;
    const attempt = session;
    fieldset.disabled = true;
    status.textContent = '';
    try {
      await db.writeStudyHours(value);
      if (attempt !== session) return;
      draw(value);
      status.textContent = value === null
        ? 'Preferred study hours cleared from this browser.'
        : 'Preferred study hours saved in this browser.';
    } catch (error) {
      if (attempt === session) status.textContent = error instanceof Error ? error.message : 'Could not save preferred study hours.';
    } finally {
      if (attempt === session) fieldset.disabled = false;
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void apply({ start: start.value, end: end.value });
  });
  clear.addEventListener('click', () => { if (saved !== null) void apply(null); });

  return {
    reset() {
      session++;
      db = null;
      fieldset.disabled = true;
      draw(null);
      status.textContent = '';
    },
    async show(store: PlannerStore) {
      const attempt = ++session;
      try {
        const value = await store.readStudyHours();
        if (attempt !== session) return;
        draw(value);
        db = store;
        fieldset.disabled = false;
      } catch {
        if (attempt === session) status.textContent = 'Browser storage is unavailable. Preferred study hours cannot be saved.';
      }
    },
  };
}

export function wirePlanner() {
  const panel = document.getElementById('planner');
  const form = document.querySelector<HTMLFormElement>('#draft-form');
  const fieldset = form?.querySelector('fieldset');
  const due = form?.querySelector<HTMLInputElement>('[name=due]');
  const filter = document.querySelector<HTMLSelectElement>('#draft-subject-filter');
  const status = document.getElementById('draft-status');
  const content = document.getElementById('draft-groups');
  if (!panel || !form || !fieldset || !due || !filter || !status || !content) return (_visible: boolean) => {};

  const studyHours = wireStudyHours(panel);
  let tasks: DraftTask[] = [];
  let session = 0;
  let busy = false;
  let drawnDay = '';
  let store: PlannerStore | null = null;

  const draw = () => {
    const today = localDay(new Date());
    drawnDay = today;
    const active = filter.value;
    const subjects = [...new Set(tasks.map(task => task.subject).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));
    filter.replaceChildren(new Option('All subjects', ''), ...subjects.map(subject => new Option(subject, subject)));
    filter.value = subjects.includes(active) ? active : '';
    const groups = tasksForView(tasks, today, filter.value);
    const headings = { due: 'Due today or overdue', later: 'Upcoming', snoozed: 'Snoozed', completed: 'Completed' };
    const nodes = document.createDocumentFragment();
    for (const key of ['due', 'later', 'snoozed', 'completed'] as const) {
      if (!groups[key].length) continue;
      const heading = document.createElement('h3');
      heading.textContent = headings[key];
      const ul = document.createElement('ul');
      for (const task of groups[key]) {
        const li = document.createElement('li');
        const text = document.createElement('span');
        text.textContent = `${task.title} · Due ${task.dueDate}${task.subject ? ` · ${task.subject}` : ''}` +
          (key === 'snoozed' ? ` · Snoozed until ${task.snoozedUntil}` : '');
        const controls = document.createElement('div');
        controls.className = 'draft-controls';
        const control = (label: string, action: DraftChange | (() => DraftChange)) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          button.setAttribute('aria-label', `${label}: ${task.title}`);
          button.addEventListener('click', () => {
            const change = typeof action === 'function' ? action() : action;
            if (change.kind !== 'remove' || window.confirm(`Remove this draft from this browser?\n\n${task.title}`)) {
              void apply(change, button.getAttribute('aria-label') ?? '');
            }
          });
          controls.append(button);
        };
        if (task.completed) control('Reopen', { kind: 'reopen', id: task.id });
        else {
          control('Mark done', { kind: 'complete', id: task.id });
          if (key === 'snoozed') control('Unsnooze', { kind: 'unsnooze', id: task.id });
          else control('Snooze until tomorrow', () => {
            const now = new Date();
            return { kind: 'snooze', id: task.id, today: localDay(now), until: localDay(now, 1) };
          });
        }
        control('Remove', { kind: 'remove', id: task.id });
        li.append(text, controls);
        ul.append(li);
      }
      nodes.append(heading, ul);
    }
    if (!nodes.childNodes.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No drafts yet. Add a deadline to get started.';
      nodes.append(empty);
    }
    content.replaceChildren(nodes);
  };

  const apply = async (change: DraftChange, focusLabel = '') => {
    if (busy || !store || panel.hidden) return;
    const attempt = session;
    busy = true;
    fieldset.disabled = true;
    status.textContent = '';
    try {
      const result = await store.update(change);
      if (attempt !== session) return;
      tasks = result;
      if (change.kind === 'add') { form.reset(); due.value = localDay(new Date()); }
      draw();
      status.textContent = change.kind === 'remove' ? 'Draft removed from this browser.' : 'Draft saved in this browser.';
      if (focusLabel) {
        const existing = [...content.querySelectorAll('button')]
          .find(button => button.getAttribute('aria-label') === focusLabel);
        (existing ?? filter).focus();
      }
    } catch (error) {
      if (attempt === session) status.textContent = error instanceof Error ? error.message : 'Could not save the draft.';
    } finally {
      if (attempt === session) { busy = false; fieldset.disabled = false; }
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !panel.hidden && store && !busy &&
      drawnDay !== localDay(new Date())) draw();
  });
  filter.addEventListener('change', draw);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const fields = new FormData(form);
    void apply({ kind: 'add', input: { id: crypto.randomUUID(), title: String(fields.get('title') ?? ''),
      subject: String(fields.get('subject') ?? ''), dueDate: due.value } });
  });

  return (visible: boolean) => {
    if (visible === !panel.hidden) return;
    const attempt = ++session;
    panel.hidden = !visible;
    studyHours?.reset();
    fieldset.disabled = true;
    filter.disabled = true;
    busy = false;
    if (!visible) {
      store?.close();
      store = null;
      tasks = [];
      form.reset();
      filter.replaceChildren(new Option('All subjects', ''));
      status.textContent = '';
      content.replaceChildren();
      return;
    }
    due.value = localDay(new Date());
    status.textContent = 'Reading drafts from this browser…';
    void (async () => {
      try {
        const db = await openDraftStore(window.indexedDB);
        if (attempt !== session) { db.close(); return; }
        store = db;
        void studyHours?.show(db);
        const result = await db.read();
        if (attempt !== session) return;
        tasks = result;
        draw();
        fieldset.disabled = false;
        filter.disabled = false;
        status.textContent = '';
      } catch {
        if (attempt === session) status.textContent = 'Browser storage is unavailable. Drafts cannot be saved.';
      }
    })();
  };
}
