import { localDay, orderedStudyBlocks, tasksForView } from './planner-store.ts';
import type { DraftTask, StudyBlock, StudyHours } from './planner-store.ts';
import type { SavedFileDeadlineScope } from './calendar.ts';

type AgendaDay = { date: string; deadlines: DraftTask[]; blocks: StudyBlock[] };
type AgendaSnapshot = { days: AgendaDay[]; hours: StudyHours | null; now: Date };
export type AgendaHours = StudyHours | null | 'reading' | 'unavailable';

const minuteOfDay = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export function unallocatedPreferredMinutes(
  date: string, blocks: readonly StudyBlock[], hours: StudyHours | null, now: Date,
): number | null {
  if (hours === null) return null;
  const today = localDay(now);
  if (date < today) return 0;
  const elapsed = now.getHours() * 60 + now.getMinutes() +
    (now.getSeconds() !== 0 || now.getMilliseconds() !== 0 ? 1 : 0);
  const from = Math.max(minuteOfDay(hours.start), date === today ? elapsed : 0);
  const until = minuteOfDay(hours.end);
  if (from >= until) return 0;

  const intervals = blocks.filter(block => block.day === date).map(block => ({
    start: Math.max(from, minuteOfDay(block.start)),
    end: Math.min(until, minuteOfDay(block.end)),
  })).sort((a, b) => a.start - b.start || a.end - b.end);
  let unallocated = until - from;
  let coveredUntil = from;
  for (const { start, end } of intervals) {
    // Clip to the preferred window and count the union of half-open intervals.
    if (end <= start || end <= coveredUntil) continue;
    unallocated -= end - Math.max(start, coveredUntil);
    coveredUntil = end;
  }
  return unallocated;
}

export function manualAgendaForWeek(tasks: DraftTask[], blocks: StudyBlock[], now: Date): AgendaDay[] {
  const days = Array.from({ length: 7 }, (_, offset): AgendaDay =>
    ({ date: localDay(now, offset), deadlines: [], blocks: [] }));
  const byDate = new Map(days.map(day => [day.date, day]));
  const groups = tasksForView(tasks, localDay(now));
  for (const draft of [...groups.due, ...groups.later]) {
    byDate.get(draft.dueDate)?.deadlines.push(draft);
  }
  for (const block of orderedStudyBlocks(blocks)) {
    byDate.get(block.day)?.blocks.push(block);
  }
  return days;
}

function deadlineSubjectKey(subject: string): string {
  return subject ? `subject:${subject}` : 'unassigned';
}

export function agendaSubjectChoices(days: AgendaDay[]): Array<{ key: string; label: string }> {
  const subjects = [...new Set(days.flatMap(day => day.deadlines.map(draft => draft.subject)))];
  return [
    { key: 'all', label: 'All subjects' },
    ...subjects.sort((a, b) => a.localeCompare(b)).map(subject => ({
      key: deadlineSubjectKey(subject),
      label: subject ? `Subject: ${subject}` : 'Unassigned deadlines',
    })),
  ];
}

export function agendaDeadlinesForSubject(day: AgendaDay, subject: string): DraftTask[] {
  return subject === 'all' ? day.deadlines : day.deadlines.filter(draft => deadlineSubjectKey(draft.subject) === subject);
}

type AgendaDayDisplay = { date: string; section: HTMLElement; hasManualItems: boolean };

export function agendaDayIsEmpty(
  date: string, hasManualItems: boolean, fileScope: SavedFileDeadlineScope,
): boolean {
  return !hasManualItems && (typeof fileScope !== 'object' || (fileScope.get(date) ?? 0) <= 0);
}

function wireAgendaDayFilter(content: HTMLElement) {
  const controls = document.createElement('div');
  controls.hidden = true;
  const label = document.createElement('label');
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.id = 'weekly-agenda-hide-empty';
  toggle.setAttribute('aria-controls', content.id);
  label.append(toggle, ' Hide days with no visible items');
  const status = document.createElement('p');
  status.id = 'weekly-agenda-hide-empty-status';
  status.setAttribute('role', 'status');
  controls.append(label, status);
  content.before(controls);

  let hideEmpty = false;
  let rows: readonly AgendaDayDisplay[] = [];
  const render = (scope: SavedFileDeadlineScope) => {
    let visible = 0;
    for (const { date, section, hasManualItems } of rows) {
      if (!content.contains(section)) continue;
      const hidden = hideEmpty && agendaDayIsEmpty(date, hasManualItems, scope);
      if (hidden && section.contains(document.activeElement)) toggle.focus({ preventScroll: true });
      section.hidden = hidden;
      if (!hidden) visible++;
    }
    const summary = !hideEmpty ? '' : visible === 0 ? 'No days have visible agenda items.' :
      `Showing ${visible} of ${rows.length} days. Clear the filter to see all dates.`;
    if (status.textContent !== summary) status.textContent = summary;
  };
  let scope: SavedFileDeadlineScope = 'hidden';
  toggle.addEventListener('change', () => {
    if (controls.closest('[hidden], [inert]') || !rows.length) {
      toggle.checked = hideEmpty;
      return;
    }
    hideEmpty = toggle.checked;
    render(scope);
  });

  return {
    updateRows(next: readonly AgendaDayDisplay[]) {
      rows = next;
      controls.hidden = rows.length === 0;
      render(scope);
    },
    updateFileScope(next: SavedFileDeadlineScope) {
      scope = next;
      render(scope);
    },
    focusFilterForHiddenDay(section: HTMLElement) {
      if (!hideEmpty || !section.hidden || !rows.some(row => row.section === section) ||
          controls.closest('[hidden], [inert]')) return false;
      toggle.focus();
      return true;
    },
    clear() {
      rows = [];
      hideEmpty = false;
      toggle.checked = false;
      controls.hidden = true;
      status.textContent = '';
    },
  };
}

export function wireWeeklyAgenda(panel: HTMLElement, findManualDeadline: (draft: DraftTask) => string,
  prepareBlockDay: (day: string) => string, findStudyBlock: (block: StudyBlock) => string,
  prepareSlotDay: (day: string) => string) {
  const content = panel.querySelector<HTMLElement>('#weekly-agenda-days');
  const refresh = panel.querySelector<HTMLButtonElement>('#weekly-preferred-refresh');
  const status = panel.querySelector<HTMLElement>('#weekly-preferred-status');
  const fileStatus = panel.querySelector<HTMLElement>('#weekly-saved-file-status');
  const subject = panel.querySelector<HTMLSelectElement>('#weekly-agenda-subject');
  const subjectStatus = panel.querySelector<HTMLElement>('#weekly-agenda-subject-status');
  const navigationStatus = panel.querySelector<HTMLElement>('#weekly-agenda-navigation-status');
  if (!content || !refresh || !status || !fileStatus || !subject || !subjectStatus || !navigationStatus) return null;
  const dayFilter = wireAgendaDayFilter(content);
  const jump = document.createElement('button');
  jump.type = 'button';
  jump.id = 'weekly-agenda-jump-today';
  jump.textContent = 'Jump to today';
  jump.setAttribute('aria-controls', content.id);
  jump.hidden = true;
  const dateJump = document.createElement('div');
  dateJump.hidden = true;
  const dateControls = document.createElement('div');
  dateControls.className = 'draft-controls';
  const dateLabelControl = document.createElement('label');
  const dateChoice = document.createElement('select');
  dateChoice.id = 'weekly-agenda-jump-date';
  dateChoice.setAttribute('aria-controls', content.id);
  dateLabelControl.htmlFor = dateChoice.id;
  dateLabelControl.textContent = 'Agenda date';
  const goDate = document.createElement('button');
  goDate.type = 'button';
  goDate.textContent = 'Jump to date';
  goDate.setAttribute('aria-controls', content.id);
  goDate.disabled = true;
  dateControls.append(dateLabelControl, dateChoice, goDate);
  dateJump.append(dateControls);
  content.before(jump, dateJump);
  const refreshEstimatesLabel = 'Refresh preferred time estimates';
  const staleDay = () => loaded?.hours ? 'The local date changed. Switch away and back to refresh the agenda.' :
    'The local date changed. Refresh agenda dates to update this view.';
  const dateHeadings = new Map<string, HTMLHeadingElement>();
  let fileScope: SavedFileDeadlineScope = 'hidden';
  let loaded: AgendaSnapshot | undefined;
  const focusDate = (date: string, control: HTMLButtonElement) => {
    if (!loaded || control.disabled || !panel.contains(control) || control.closest('[hidden], [inert]') ||
        document.visibilityState !== 'visible') return;
    if (localDay(loaded.now) !== localDay(new Date())) {
      navigationStatus.textContent = staleDay();
      return;
    }
    const heading = dateHeadings.get(date);
    const section = heading?.parentElement;
    if (!heading || !section || !content.contains(heading)) return;
    if (dayFilter.focusFilterForHiddenDay(section)) {
      navigationStatus.textContent = control === jump
        ? 'Today is hidden by the empty-days filter. Clear it to show today.'
        : 'That date is hidden by the empty-days filter. Clear it to show that date.';
      return;
    }
    if (heading.closest('[hidden], [inert]')) return;
    navigationStatus.textContent = '';
    heading.focus();
  };
  jump.addEventListener('click', () => {
    if (loaded) focusDate(localDay(loaded.now), jump);
  });
  dateChoice.addEventListener('change', () => { goDate.disabled = !dateHeadings.has(dateChoice.value); });
  goDate.addEventListener('click', () => focusDate(dateChoice.value, goDate));
  const setDateChoices = () => {
    const current = dateChoice.value;
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = 'Choose a date';
    dateChoice.replaceChildren(empty, ...Array.from(dateHeadings, ([date, heading]) => {
      const option = document.createElement('option');
      option.value = date;
      option.textContent = heading.textContent;
      return option;
    }));
    dateChoice.value = dateHeadings.has(current) ? current : '';
    goDate.disabled = !dateChoice.value;
    dateJump.hidden = dateHeadings.size === 0;
  };
  const showCount = (row: HTMLElement) => {
    const day = row.dataset.savedFileDay ?? '';
    row.hidden = typeof fileScope !== 'object';
    row.textContent = typeof fileScope === 'object' ? `Saved-file deadlines: ${fileScope.get(day) ?? 0}.` : '';
  };
  const setStatus = (text: string) => {
    if (status.textContent !== text) status.textContent = text;
  };
  const dateLabel = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

  const setChoices = (days: AgendaDay[]) => {
    const current = subject.value;
    const choices = agendaSubjectChoices(days);
    subject.replaceChildren(...choices.map(({ key, label }) => {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = label;
      return option;
    }));
    subject.value = choices.some(choice => choice.key === current) ? current : 'all';
    subject.disabled = choices.length === 1;
  };

  const clearChoices = () => {
    loaded = undefined;
    dateHeadings.clear();
    setDateChoices();
    jump.hidden = true;
    dayFilter.clear();
    setChoices([]);
    subjectStatus.textContent = '';
    navigationStatus.textContent = '';
  };

  const render = (snapshot: AgendaSnapshot) => {
    const { days, hours, now } = snapshot;
    const today = localDay(now);
    dateHeadings.clear();
    navigationStatus.textContent = '';
    const key = subject.value || 'all';
    let matches = 0;
    const nodes = document.createDocumentFragment();
    const sections: AgendaDayDisplay[] = [];
    for (const day of days) {
      const section = document.createElement('section');
      const heading = document.createElement('h4');
      const time = document.createElement('time');
      time.dateTime = day.date;
      time.textContent = dateLabel.format(new Date(`${day.date}T12:00:00`));
      heading.append(time);
      heading.tabIndex = -1;
      dateHeadings.set(day.date, heading);
      const plan = document.createElement('button');
      plan.type = 'button';
      plan.textContent = 'Plan a study block';
      plan.setAttribute('aria-label', `Plan a study block for ${day.date}`);
      plan.addEventListener('click', () => {
        if (loaded !== snapshot || panel.hidden || document.visibilityState !== 'visible' ||
            !content.contains(plan) || plan.closest('[hidden], [inert]')) return;
        navigationStatus.textContent = today === localDay(new Date()) ? prepareBlockDay(day.date) : staleDay();
      });
      section.append(heading, plan);
      if (hours !== null) {
        const slot = document.createElement('button');
        slot.type = 'button';
        slot.textContent = 'Set slot search date';
        slot.setAttribute('aria-label', `${slot.textContent}: ${day.date}`);
        slot.addEventListener('click', event => {
          if (!event.isTrusted || loaded !== snapshot || panel.hidden || document.visibilityState !== 'visible' ||
              !content.contains(slot) || slot.closest('[hidden], [inert]')) return;
          navigationStatus.textContent = today === localDay(new Date()) ? prepareSlotDay(day.date) : staleDay();
        });
        section.append(' ', slot);
      }
      const minutes = unallocatedPreferredMinutes(day.date, day.blocks, hours, now);
      if (minutes !== null) {
        const estimate = document.createElement('p');
        estimate.textContent = `Unallocated preferred time: ${minutes} wall-clock minute${minutes === 1 ? '' : 's'}.`;
        section.append(estimate);
      }

      const deadlines = agendaDeadlinesForSubject(day, key);
      matches += deadlines.length;
      const hasManualItems = deadlines.length > 0 || day.blocks.length > 0;
      sections.push({ date: day.date, section, hasManualItems });
      if (!hasManualItems) {
        const empty = document.createElement('p');
        empty.textContent = key === 'all' ? 'Nothing planned.' : 'No matching manual deadlines or study blocks.';
        section.append(empty);
      } else {
        const items = document.createElement('ul');
        for (const draft of deadlines) {
          const row = document.createElement('li');
          const target = document.createElement('button');
          target.type = 'button';
          target.textContent = `Manual deadline: ${draft.title}${draft.subject ? ` · ${draft.subject}` : ''}`;
          target.setAttribute('aria-label', `${target.textContent} · Find in manual planner`);
          target.addEventListener('click', () => {
            if (loaded === snapshot && !panel.hidden && content.contains(target) && !target.closest('[hidden], [inert]')) {
              navigationStatus.textContent = findManualDeadline(draft);
            }
          });
          row.append(target);
          items.append(row);
        }
        for (const block of day.blocks) {
          const row = document.createElement('li');
          const target = document.createElement('button');
          target.type = 'button';
          target.textContent = `Study block: ${block.start}–${block.end} · ${block.title}`;
          target.setAttribute('aria-label', `${target.textContent} · ${day.date} · Find in Study Blocks`);
          target.addEventListener('click', () => {
            if (loaded !== snapshot || panel.hidden || document.visibilityState !== 'visible' ||
                !content.contains(target) || target.closest('[hidden], [inert]')) return;
            navigationStatus.textContent = today === localDay(new Date()) ? findStudyBlock(block) : staleDay();
          });
          row.append(target);
          items.append(row);
        }
        section.append(items);
      }
      const savedFile = document.createElement('p');
      savedFile.dataset.savedFileDay = day.date;
      showCount(savedFile);
      section.append(savedFile);
      nodes.append(section);
    }
    content.replaceChildren(nodes);
    dayFilter.updateRows(sections);
    jump.hidden = !dateHeadings.has(today);
    setDateChoices();
    subjectStatus.textContent = key === 'all' ? '' :
      `Showing ${matches} matching manual deadline${matches === 1 ? '' : 's'} in the next 7 days.`;
  };
  subject.addEventListener('change', () => {
    if (loaded && !subject.disabled && !panel.hidden) render(loaded);
  });

  return {
    refresh,
    showSavedFileDeadlineCounts(scope: SavedFileDeadlineScope) {
      fileScope = scope;
      dayFilter.updateFileScope(scope);
      fileStatus.textContent = typeof scope === 'object' ? 'Saved-file counts use the last-loaded copy in this tab.' :
        {
          hidden: '',
          reading: 'Reading saved-file deadline counts…',
          none: 'No saved calendar file. No saved-file deadline counts.',
          unavailable: 'This tab could not verify saved-file deadline counts.',
        }[scope];
      for (const row of content.querySelectorAll<HTMLElement>('[data-saved-file-day]')) showCount(row);
    },
    clear() {
      clearChoices();
      content.replaceChildren();
      refresh.disabled = true;
      refresh.textContent = refreshEstimatesLabel;
      setStatus('');
    },
    unavailable() {
      clearChoices();
      refresh.disabled = true;
      refresh.textContent = refreshEstimatesLabel;
      setStatus('Preferred time estimates are unavailable.');
      const message = document.createElement('p');
      message.textContent = 'The manual agenda is unavailable.';
      content.replaceChildren(message);
    },
    draw(days: AgendaDay[], hours: AgendaHours, now: Date) {
      const savedHours = hours && typeof hours === 'object' ? hours : null;
      refresh.disabled = false;
      refresh.textContent = savedHours ? refreshEstimatesLabel : 'Refresh agenda dates';
      if (savedHours) {
        const time = [now.getHours(), now.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
        setStatus(`Preferred time checked ${localDay(now)} at ${time} local time.`);
      } else if (hours === 'reading') {
        setStatus('Reading preferred study hours…');
      } else if (hours === 'unavailable') {
        setStatus('Preferred time estimates are unavailable.');
      } else {
        setStatus('Save preferred study hours to see unallocated time.');
      }
      loaded = { days, hours: savedHours, now };
      setChoices(days);
      render(loaded);
    },
  };
}
