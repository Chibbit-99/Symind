import { tasksForView } from './planner-store.ts';
import type { DraftTask } from './planner-store.ts';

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
};

export function summarizeManualSubjects(tasks: DraftTask[], today: string): SubjectSummary[] {
  const map = new Map<string, SubjectSummary>();
  const groups = tasksForView(tasks, today);
  for (const bucket of ['due', 'later', 'snoozed', 'completed'] as const) {
    for (const task of groups[bucket]) {
      let row = map.get(task.subject);
      if (!row) {
        row = { subject: task.subject || null, due: 0, later: 0, snoozed: 0, completed: 0, earliest: null };
        map.set(task.subject, row);
      }
      row[bucket]++;
      // Existing groups are ordered by due date; snoozed and completed dates
      // never become the earliest active manual deadline.
      if ((bucket === 'due' || bucket === 'later') && row.earliest === null) row.earliest = task.dueDate;
    }
  }
  return [...map.values()].sort((a, b) => {
    if (a.subject === null) return b.subject === null ? 0 : 1;
    if (b.subject === null) return -1;
    return a.subject.localeCompare(b.subject) || (a.subject === b.subject ? 0 : a.subject < b.subject ? -1 : 1);
  });
}

export function wireSubjectsSummary(panel: HTMLElement, openLocalList: (subject: string | null) => string,
  focusNewDeadline: () => void, prepareNamedDraft: (subject: string) => string) {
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
  let generation = 0;
  const visible = () => !panel.hidden && !section.hidden;
  newDeadline.addEventListener('click', () => {
    if (visible() && !newDeadline.hidden) focusNewDeadline();
  });

  const render = () => {
    const current = ++generation;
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
      if (subject !== null) {
        const actions = document.createElement('div');
        actions.className = 'draft-controls';
        const draft = document.createElement('button');
        draft.type = 'button';
        draft.textContent = 'New deadline';
        draft.setAttribute('aria-label', `New deadline in subject: ${subject}`);
        draft.addEventListener('click', event => {
          if (!event.isTrusted || !visible() || current !== generation || !content.contains(draft) ||
              draft.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
          announceNavigation(prepareNamedDraft(subject));
        });
        actions.append(action, draft);
        item.append(actions);
      } else item.append(action);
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
      resetFilters();
      filter.hidden = true;
      status.textContent = message;
      newDeadline.hidden = true;
      content.replaceChildren();
    },
    draw(summary: SubjectSummary[]) {
      rows = summary;
      if (!rows.length) resetFilters();
      render();
    },
  };
}
