import { MAX_SAVED_SUBJECT_NAME, MAX_SAVED_SUBJECTS, savedSubjectName, tasksForView } from './planner-store.ts';
import type { DraftTask, openDraftStore, SavedSubject } from './planner-store.ts';

const MAX_SUBJECT_SEARCH = 60;
const unassignedLabel = 'No subject assigned';
const comparable = (value: string) => value.normalize('NFC').toLowerCase().normalize('NFC');

type SubjectSummary = {
  subject: string | null;
  due: number;
  later: number;
  snoozed: number;
  completed: number;
  earliest: string | null;
  earliestCount: number;
  earliestTask: DraftTask | null;
};
type EarliestDeadline = Pick<DraftTask, 'id' | 'title' | 'subject' | 'dueDate'>;

export function summarizeManualSubjects(tasks: DraftTask[], today: string): SubjectSummary[] {
  const map = new Map<string, SubjectSummary>();
  const groups = tasksForView(tasks, today);
  for (const bucket of ['due', 'later', 'snoozed', 'completed'] as const) {
    for (const task of groups[bucket]) {
      let row = map.get(task.subject);
      if (!row) {
        row = { subject: task.subject || null, due: 0, later: 0, snoozed: 0, completed: 0,
          earliest: null, earliestCount: 0, earliestTask: null };
        map.set(task.subject, row);
      }
      row[bucket]++;
      // Snoozed and completed dates do not count, and ties have no single target.
      if (bucket !== 'due' && bucket !== 'later') continue;
      if (row.earliest === null || task.dueDate < row.earliest) {
        row.earliest = task.dueDate;
        row.earliestCount = 1;
        row.earliestTask = task;
      } else if (task.dueDate === row.earliest) {
        row.earliestCount++;
        row.earliestTask = null;
      }
    }
  }
  return [...map.values()].sort((a, b) => {
    if (a.subject === null) return b.subject === null ? 0 : 1;
    if (b.subject === null) return -1;
    return a.subject.localeCompare(b.subject) || (a.subject === b.subject ? 0 : a.subject < b.subject ? -1 : 1);
  });
}

export function wireSubjectsSummary(panel: HTMLElement, openLocalList: (subject: string | null) => string,
  focusNewDeadline: () => void, prepareNamedDraft: (subject: string) => string,
  findEarliest: (reviewed: EarliestDeadline, localDate: string) => string,
  weekly: { has: (subject: string, day: string) => boolean; open: (subject: string, day: string) => string }) {
  const section = panel.querySelector<HTMLElement>('#subjects');
  const status = section?.querySelector<HTMLElement>('#subjects-status');
  const content = section?.querySelector<HTMLElement>('#subjects-summary');
  const newDeadline = section?.querySelector<HTMLButtonElement>('#subjects-new-deadline');
  if (!section || !status || !content || !newDeadline) return null;

  const filter = document.createElement('div');
  const label = document.createElement('label');
  const activeOnly = document.createElement('input');
  activeOnly.id = 'subjects-active-only';
  activeOnly.type = 'checkbox';
  activeOnly.setAttribute('aria-controls', content.id);
  label.append(activeOnly, ' Only show subjects with active deadlines');
  const searchLabel = document.createElement('label');
  searchLabel.htmlFor = 'subjects-search';
  searchLabel.textContent = 'Find a subject';
  const search = document.createElement('input');
  search.type = 'search';
  search.id = searchLabel.htmlFor;
  search.maxLength = MAX_SUBJECT_SEARCH;
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.setAttribute('aria-controls', content.id);
  const clearSearch = document.createElement('button');
  clearSearch.type = 'button';
  clearSearch.textContent = 'Clear subject search';
  clearSearch.disabled = true;
  const sortLabel = document.createElement('label');
  const sort = document.createElement('select');
  sort.id = 'subjects-sort';
  sortLabel.htmlFor = sort.id;
  sortLabel.textContent = 'Sort subject groups';
  sort.setAttribute('aria-controls', content.id);
  const sortHelp = document.createElement('p');
  sortHelp.id = 'subjects-sort-help';
  sortHelp.textContent = 'Earliest due uses active deadlines only. Groups without an active deadline come last.';
  sort.setAttribute('aria-describedby', sortHelp.id);
  for (const [value, text] of [['name', 'Subject name'], ['due', 'Earliest due']] as const) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    sort.append(option);
  }
  status.setAttribute('role', 'status');
  const navigationStatus = document.createElement('div');
  navigationStatus.id = 'subjects-navigation-status';
  navigationStatus.setAttribute('role', 'status');
  status.after(navigationStatus);
  const announceNavigation = (message = '') => {
    if (navigationStatus.textContent !== message) navigationStatus.textContent = message;
  };
  filter.append(label, searchLabel, search, ' ', clearSearch, sortLabel, sort, sortHelp);
  filter.hidden = true;
  content.before(filter);

  let rows: SubjectSummary[] = [];
  let shownDay = '';
  let generation = 0;
  const visible = () => !panel.hidden && !section.hidden;
  newDeadline.addEventListener('click', () => {
    if (visible() && !newDeadline.hidden) focusNewDeadline();
  });

  const render = () => {
    const current = ++generation;
    const localDate = shownDay;
    announceNavigation();
    const selected = activeOnly.checked;
    const value = search.value;
    const query = value.length <= MAX_SUBJECT_SEARCH && !/\p{Cc}/u.test(value) ? comparable(value.trim()) : null;
    const scoped = selected ? rows.filter(row => row.due > 0 || row.later > 0) : rows;
    const shown = query === null ? [] : query ? scoped.filter(row =>
      comparable(row.subject ?? unassignedLabel).includes(query)) : scoped;
    // Summary arrives in the existing name order. toSorted keeps that
    // order for equal local dates (and when both groups have no active date).
    const ordered = sort.value === 'due' ? shown.toSorted((a, b) => {
      if (a.earliest === b.earliest) return 0;
      if (a.earliest === null) return 1;
      if (b.earliest === null) return -1;
      return a.earliest < b.earliest ? -1 : 1;
    }) : shown;
    clearSearch.disabled = !value;
    if (!rows.length) status.textContent = 'No manual deadlines saved in this browser.';
    else if (query === null) status.textContent = 'Use up to 60 plain-text characters to find a subject.';
    else if (query) {
      const scope = selected ? 'active subject groups' : 'subject groups';
      status.textContent = shown.length ? `Showing ${shown.length} of ${scoped.length} ${scope} that match your search.` :
        `No ${scope} match your search.`;
    } else status.textContent = !selected ? '' : shown.length ?
      `Showing ${shown.length} of ${rows.length} subject groups with active deadlines.` :
      'No subjects have active deadlines in this browser.';
    filter.hidden = rows.length === 0;
    newDeadline.hidden = rows.length !== 0;
    const nodes = document.createDocumentFragment();
    for (const row of ordered) {
      const item = document.createElement('li');
      const heading = document.createElement('h4');
      heading.textContent = row.subject === null ? unassignedLabel : 'Subject: ' + row.subject;
      const counts = document.createElement('p');
      counts.textContent = 'Due today or overdue: ' + row.due + ' · Upcoming: ' + row.later +
        ' · Snoozed: ' + row.snoozed + ' · Completed: ' + row.completed;
      const earliest = document.createElement('p');
      if (row.earliest) {
        const date = document.createElement('time');
        date.dateTime = row.earliest;
        date.textContent = row.earliest;
        earliest.append('Earliest active deadline: ', date);
        if (row.earliestTask) earliest.append(' · ', row.earliestTask.title);
        else earliest.append(' · ', String(row.earliestCount), ' active deadlines share this date.');
      } else earliest.textContent = 'No active deadlines.';
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = row.subject === null ? 'Show unassigned deadlines' : 'Show subject deadlines';
      if (row.subject !== null) action.setAttribute('aria-label', 'Show deadlines for subject: ' + row.subject);
      action.addEventListener('click', () => {
        if (!visible() || current !== generation || !action.isConnected || !content.contains(action) ||
            action.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
        announceNavigation(openLocalList(row.subject));
      });
      item.append(heading, counts, earliest);
      const subject = row.subject;
      const actions = document.createElement('div');
      actions.className = 'draft-controls';
      actions.append(action);
      if (subject !== null) {
        const draft = document.createElement('button');
        draft.type = 'button';
        draft.textContent = 'New deadline';
        draft.setAttribute('aria-label', `New deadline in subject: ${subject}`);
        draft.addEventListener('click', event => {
          if (!event.isTrusted || !visible() || current !== generation || !content.contains(draft) ||
              draft.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
          announceNavigation(prepareNamedDraft(subject));
        });
        actions.append(draft);
      }
      if (row.earliestTask) {
        const { id, title, subject, dueDate } = row.earliestTask;
        const next = document.createElement('button');
        next.type = 'button';
        next.textContent = 'Find earliest deadline';
        next.setAttribute('aria-label', `Find earliest deadline for ${row.subject === null ? 'unassigned deadlines' : 'subject: ' + subject}`);
        next.addEventListener('click', event => {
          if (!event.isTrusted || !visible() || current !== generation || !content.contains(next) ||
            next.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
          announceNavigation(findEarliest({ id, title, subject, dueDate }, localDate));
        });
        actions.append(next);
      }
      if (weekly.has(subject ?? '', localDate)) {
        const plan = document.createElement('button');
        plan.type = 'button';
        plan.textContent = 'Find in weekly planner';
        plan.setAttribute('aria-label', subject === null ? 'Find unassigned deadlines in weekly planner' :
          'Find in weekly planner for subject: ' + subject);
        plan.addEventListener('click', event => {
          if (!event.isTrusted || !visible() || current !== generation || !content.contains(plan) ||
              plan.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
          announceNavigation(weekly.open(subject ?? '', localDate));
        });
        actions.append(plan);
      }
      if (actions.childElementCount > 1) item.append(actions);
      else item.append(action);
      nodes.append(item);
    }
    content.replaceChildren(nodes);
  };
  activeOnly.addEventListener('change', () => {
    if (visible() && !filter.hidden) render();
  });

  search.addEventListener('input', () => {
    if (visible() && !filter.hidden) render();
  });
  sort.addEventListener('change', () => {
    if (visible() && !filter.hidden) render();
  });
  clearSearch.addEventListener('click', () => {
    if (!visible() || filter.hidden || clearSearch.disabled) return;
    search.value = '';
    render();
    search.focus();
  });

  const resetFilters = () => {
    activeOnly.checked = false;
    search.value = '';
    sort.value = 'name';
    clearSearch.disabled = true;
  };
  return {
    clear(message = '') {
      generation++;
      announceNavigation();
      rows = [];
      shownDay = '';
      resetFilters();
      filter.hidden = true;
      status.textContent = message;
      newDeadline.hidden = true;
      content.replaceChildren();
    },
    draw(summary: SubjectSummary[], today: string) {
      rows = summary;
      shownDay = today;
      if (!rows.length) resetFilters();
      render();
    },
  };
}

type ShelfStore = Pick<Awaited<ReturnType<typeof openDraftStore>>, 'readSavedSubjects' | 'changeSavedSubjects'>;

export function wireSubjectShelf(panel: HTMLElement, store: () => ShelfStore | null, prepare: (name: string) => string,
  loadedDeadlineNames: () => readonly string[]) {
  const section = panel.querySelector('#subjects');
  if (!section) return null;
  const button = (text: string) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = text;
    return node;
  };
  const toggle = button('Saved subject names');
  toggle.setAttribute('aria-controls', 'subject-shelf');
  const shelf = document.createElement('section');
  shelf.id = 'subject-shelf';
  shelf.setAttribute('aria-label', 'Saved subject names');
  const help = document.createElement('p');
  help.textContent = 'Names stay in this browser unless you explicitly include them in a local planner copy. They are not part of the desktop archive. ' +
    'Forgetting a name here does not remove subjects or deadlines. Close and reopen to see changes from other tabs.';
  const form = document.createElement('form');
  form.setAttribute('aria-label', 'Save a subject name');
  const label = document.createElement('label');
  label.htmlFor = 'subject-shelf-name';
  label.textContent = 'Subject name';
  const input = document.createElement('input');
  input.id = label.htmlFor;
  input.maxLength = MAX_SAVED_SUBJECT_NAME;
  input.autocomplete = 'off';
  input.required = true;
  const add = button('Save name');
  add.type = 'submit';
  form.append(label, ' ', input, ' ', add);
  const reuse = document.createElement('div');
  const reuseLabel = document.createElement('label');
  const choice = document.createElement('select');
  choice.id = 'subject-shelf-deadline-name';
  choice.style.maxWidth = '100%';
  reuseLabel.htmlFor = choice.id;
  reuseLabel.textContent = 'Subject from loaded deadlines';
  const choose = button('Fill name');
  reuse.append(reuseLabel, ' ', choice, ' ', choose);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const list = document.createElement('ul');
  shelf.append(help, reuse, form, status, list);
  section.append(toggle, shelf);

  let generation = 0;
  let busy = false;
  let names: SavedSubject[] = [];
  const visible = (control: HTMLElement) => panel.contains(control) && section.contains(control) &&
    !control.closest('[hidden], [inert]') && document.visibilityState === 'visible';
  const canReuse = (name: string) => savedSubjectName(name) === name && !names.some(row => row.name === name);
  const currentDeadlineNames = () => [...new Set(loadedDeadlineNames().filter(canReuse))]
    .sort((a, b) => a.localeCompare(b) || (a === b ? 0 : a < b ? -1 : 1));
  const clearDeadlineNames = () => {
    reuse.hidden = true;
    choice.replaceChildren();
    choose.disabled = true;
  };
  const refreshDeadlineNames = () => {
    if (shelf.hidden || form.hidden || !store()) return;
    const choices = currentDeadlineNames();
    if (choices.length === 0) { clearDeadlineNames(); return; }
    if (choice.options.length === choices.length + 1 &&
        choices.every((name, index) => choice.options[index + 1]?.value === name)) return;
    const selected = choice.value;
    const option = (value: string, label: string) => {
      const item = document.createElement('option');
      item.value = value;
      item.textContent = label;
      return item;
    };
    choice.replaceChildren(option('', 'Choose a name'), ...choices.map(name => option(name, name)));
    choice.value = choices.includes(selected) ? selected : '';
    choose.disabled = choice.value === '';
    reuse.hidden = false;
  };
  choice.addEventListener('change', () => {
    if (visible(choice)) choose.disabled = choice.value === '';
  });
  choose.addEventListener('click', event => {
    if (!event.isTrusted || !visible(choose) || !visible(input) || !store() || busy || choose.disabled) return;
    const name = choice.value;
    if (!canReuse(name) || !loadedDeadlineNames().includes(name)) {
      status.textContent = 'This subject is no longer available from the loaded deadlines.';
      return;
    }
    if (input.value !== '' || input.validity.badInput) {
      status.textContent = 'Clear the current name before filling it from a deadline.';
      return;
    }
    input.value = name;
    status.textContent = 'Name filled in. Use Save name to keep it in this browser.';
    input.focus();
  });
  const close = () => {
    generation++;
    busy = false;
    add.removeAttribute('aria-disabled');
    names = [];
    clearDeadlineNames();
    input.value = '';
    status.textContent = '';
    list.replaceChildren();
    shelf.hidden = true;
    form.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  };
  const reset = () => { close(); toggle.hidden = true; };
  const render = () => {
    const current = generation;
    const nodes = document.createDocumentFragment();
    for (const subject of names) {
      const row = document.createElement('li');
      const title = document.createElement('p');
      title.textContent = subject.name;
      const use = button('New deadline');
      const forget = button('Forget name');
      use.setAttribute('aria-label', 'New deadline using saved name: ' + subject.name);
      forget.setAttribute('aria-label', 'Forget saved name: ' + subject.name);
      const actions = document.createElement('div');
      actions.className = 'draft-controls';
      actions.append(use, forget);
      row.append(title, actions);
      nodes.append(row);
      use.addEventListener('click', event => {
        if (!event.isTrusted || busy || current !== generation || !visible(use) || !store()) return;
        status.textContent = prepare(subject.name);
      });
      forget.addEventListener('click', event => {
        if (!event.isTrusted || busy || current !== generation || !visible(forget)) return;
        void change('forget', subject, forget);
      });
    }
    list.replaceChildren(nodes);
  };
  const change = async (kind: 'remember' | 'forget', subject: SavedSubject, control: HTMLElement) => {
    const db = store();
    if (!db || busy || form.hidden || !visible(control)) return;
    const current = generation;
    const submitted = input.value;
    const sameShelf = () => current === generation && store() === db && section.contains(shelf) &&
      panel.contains(shelf) && !form.hidden && !shelf.closest('[hidden], [inert]');
    const mayWrite = () => sameShelf() && visible(control);
    busy = true;
    add.setAttribute('aria-disabled', 'true');
    try {
      const result = await db.changeSavedSubjects({ kind, subject }, mayWrite);
      // The write guard is checked before issuing the mutation. Once it
      // finishes, refresh this same shelf even if the browser tab went hidden.
      if (!sameShelf() || result.kind === 'stale') return;
      const focusName = kind === 'forget' && visible(control) && document.activeElement === control;
      names = result.subjects;
      render();
      refreshDeadlineNames();
      if (focusName) input.focus();
      if (result.kind === 'saved') {
        if (kind === 'remember' && input.value === submitted) input.value = '';
        status.textContent = kind === 'remember' ? 'Subject name saved on this browser.' :
          'Name forgotten. No deadlines were removed.';
      } else {
        status.textContent = result.kind === 'duplicate' ? 'That exact name is already saved.' :
          result.kind === 'full' ? `You can save up to ${MAX_SAVED_SUBJECTS} subject names.` :
          'This saved name changed in another tab. Nothing was forgotten.';
      }
    } catch {
      if (mayWrite()) status.textContent = 'Could not change saved subject names.';
    } finally {
      if (current === generation) {
        busy = false;
        add.removeAttribute('aria-disabled');
      }
    }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!event.isTrusted || !visible(form) || busy) return;
    const name = savedSubjectName(input.value);
    if (!name) { status.textContent = 'Enter a plain-text subject name of up to 60 characters.'; return; }
    void change('remember', { id: crypto.randomUUID(), name }, add);
  });
  toggle.addEventListener('click', async event => {
    if (!event.isTrusted || !visible(toggle)) return;
    if (!shelf.hidden) { close(); return; }
    const db = store();
    const current = generation;
    shelf.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    status.textContent = db ? 'Reading saved subject names…' : 'Saved subject names are not available in this tab.';
    if (!db) return;
    try {
      const result = await db.readSavedSubjects();
      if (current !== generation || store() !== db) return;
      names = result;
      render();
      form.hidden = false;
      refreshDeadlineNames();
      status.textContent = names.length ? '' : 'No subject names saved separately yet.';
    } catch {
      if (current === generation && store() === db) status.textContent = 'Saved subject names could not be read in this browser.';
    }
  });
  reset();
  window.addEventListener('pagehide', reset);
  return {
    reset, refreshDeadlineNames, show: () => { toggle.hidden = false; },
    canRestore: () => !busy && input.value === '',
    acceptRestored(subjects: SavedSubject[]) {
      if (shelf.hidden) return;
      generation++;
      names = subjects;
      render();
      form.hidden = false;
      refreshDeadlineNames();
      status.textContent = 'Subject names restored on this browser.';
    },
  };
}
