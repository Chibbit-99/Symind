import type { CalendarPreview, CalendarPreviewItem, CalendarTime } from '../../../packages/shared/src/calendar.ts';
import { MAX_CALENDAR_BYTES, MAX_CALENDAR_ITEMS, previewCalendar } from '../../../packages/shared/src/calendar.ts';
import { calendarStorage } from './calendar-import-store.ts';
import type { ImportedItem, SavedCalendar } from './calendar-import-store.ts';
import type { PrepareCalendarDeadline } from './planner.ts';
import { isLocalDay, localDay } from './planner-store.ts';
import { MAX_WEEK_CALENDAR_EXCLUSIONS, temporaryAllDayDates, temporaryCalendarConflict } from './study-slot.ts';
import type { ReviewedCalendarExclusion, TemporaryCalendarConflict } from './study-slot.ts';

function label(time: CalendarTime): string {
  switch (time.kind) {
    case 'date': return `${time.value} (all day)`;
    case 'floating': return `${time.value.replace('T', ' ')} (local time, no zone specified)`;
    case 'instant':
      return `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short',
        timeZone: time.timeZone }).format(new Date(time.value))} (${time.timeZone})`;
  }
}

type PreviewTiming = Pick<CalendarPreviewItem,
  'explicitUtcEnd' | 'explicitNamedEnd' | 'utcDurationEnd' | 'allDayLastDate' | 'noAvailability'>;
function render(items: (ImportedItem & PreviewTiming)[],
  use?: (control: HTMLButtonElement, item: ImportedItem) => void, showPreviewEnd = false,
  avoid?: (control: HTMLButtonElement, item: typeof items[number], target: 'slot' | 'week' | 'canvas-week') => void): DocumentFragment {
  const rows = document.createDocumentFragment();
  for (const item of items) {
    const li = document.createElement('li');
    const when = showPreviewEnd && item.when.kind === 'date' && item.allDayLastDate && item.allDayLastDate !== item.when.value
      ? `${item.when.value} through ${item.allDayLastDate} (all day)` : label(item.when);
    const allDay = avoid && temporaryAllDayDates(item, new Date());
    const description = `${item.title} · ${item.kind === 'deadline' ? 'Due ' : ''}${when}`;
    if (allDay) {
      const summary = document.createElement('span');
      summary.textContent = description;
      li.append(summary);
    } else li.textContent = description;
    const previewEnd = item.explicitUtcEnd ?? item.explicitNamedEnd ?? item.utcDurationEnd;
    if (showPreviewEnd && previewEnd) {
      const end = document.createElement('time');
      end.dateTime = previewEnd.value;
      end.textContent = label(previewEnd);
      li.append(' · Ends ', end);
      if (item.utcDurationEnd) li.append(' (from event duration)');
    }
    if (showPreviewEnd && item.noAvailability) li.append(' · Not used to block study time.');
    if (item.sourceUrl) {
      const url = new URL(item.sourceUrl);
      if (url.protocol === 'https:' && !url.username && !url.password) {
        const link = document.createElement('a');
        link.href = url.href;
        link.rel = 'noopener noreferrer';
        link.target = '_blank';
        link.textContent = 'Open calendar item source';
        li.append(' · ', link);
      }
    }
    const canCopyDate = item.when.kind === 'date' ||
      item.when.kind === 'instant' && (!showPreviewEnd || item.when.timeZone === 'UTC');
    if (use && item.kind === 'deadline' && canCopyDate && item.title.trim() && item.title.length <= 160) {
      const timed = item.when.kind === 'instant';
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = timed ? 'Review date-only calendar draft' : showPreviewEnd ? 'Copy to draft' : 'Use in manual planner';
      action.setAttribute('aria-label', action.textContent + ': ' + item.title);
      if (timed) action.setAttribute('aria-expanded', 'false');
      action.addEventListener('click', event => {
        if ((!showPreviewEnd && !timed) || event.isTrusted) use(action, item);
      });
      li.append(' · ', action);
    }
    if (avoid) {
      const timed = temporaryCalendarConflict(item, new Date());
      const dayLabel = allDay && allDay.day === allDay.lastDay ? 'date' : 'dates';
      const choices = allDay ? [['week', `Avoid all-day ${dayLabel} in weekly preview`]] as const :
        timed && item.explicitNamedEnd ? [['week', 'Avoid in weekly preview']] as const :
        timed ? [['slot', 'Avoid in study slots'], ['week', 'Avoid in weekly preview']] as const : [];
      const canvasChoice = ['canvas-week', 'Set aside for Canvas week'] as const;
      for (const [target, label] of allDay || timed ? [...choices, canvasChoice] : choices) {
        const action = document.createElement('button');
        action.type = 'button';
        action.textContent = label;
        action.setAttribute('aria-label', `${label}: ${item.title}`);
        if (target === 'canvas-week') action.setAttribute('aria-pressed', 'false');
        action.addEventListener('click', event => {
          if (target === 'slot' || event.isTrusted) avoid(action, item, target);
        });
        li.append(' · ', action);
      }
    }
    rows.append(li);
  }
  return rows;
}

const counts = ({ items, skipped }: Pick<SavedCalendar, 'items' | 'skipped'>) =>
  `${items.length} item(s) · ${skipped} skipped (unsupported, inactive, or incomplete)`;

const COMPARISON_LIMIT = 10;
type ComparisonRows = { total: number; shown: Pick<ImportedItem, 'kind' | 'title' | 'when'>[] };

// Match exactly the fields the browser keeps. A row that occurs twice must
// match twice; order, upload metadata, and preview-only timing do not count.
export function compareCalendarReplacement(saved: readonly ImportedItem[], proposed: readonly ImportedItem[]) {
  if (saved.length > MAX_CALENDAR_ITEMS || proposed.length > MAX_CALENDAR_ITEMS) return null;
  const key = (item: ImportedItem) => JSON.stringify([item.kind, item.title, item.when.kind, item.when.value,
    item.when.kind === 'instant' ? item.when.timeZone : null, item.sourceUrl]);
  const unmatched = (base: readonly ImportedItem[], next: readonly ImportedItem[]): ComparisonRows => {
    const counts = new Map<string, number>();
    for (const item of base) {
      const id = key(item);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const result: ComparisonRows = { total: 0, shown: [] };
    for (const { kind, title, when, sourceUrl } of next) {
      const id = key({ kind, title, when, sourceUrl });
      const count = counts.get(id) ?? 0;
      if (count > 0) counts.set(id, count - 1);
      else {
        result.total++;
        if (result.shown.length < COMPARISON_LIMIT) result.shown.push({ kind, title, when });
      }
    }
    return result;
  };
  const added = unmatched(saved, proposed);
  return { added, removed: unmatched(proposed, saved), unchanged: proposed.length - added.total };
}

/** Save the due/start date only; never use event ends or this browser's timezone. */
export function calendarRetentionRange(preview: CalendarPreview, first: string, last: string): CalendarPreview | null {
  if (!isLocalDay(first) || !isLocalDay(last) || first > last || preview.items.length > MAX_CALENDAR_ITEMS) return null;
  const formats = new Map<string, Intl.DateTimeFormat>();
  const items: CalendarPreview['items'] = [];
  try {
    for (const item of preview.items) {
      const { when } = item;
      let day = when.value.slice(0, 10);
      if (when.kind === 'instant') {
        let format = formats.get(when.timeZone);
        if (!format) {
          format = new Intl.DateTimeFormat('en-CA', { timeZone: when.timeZone, calendar: 'gregory',
            numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' });
          formats.set(when.timeZone, format);
        }
        const parts = format.formatToParts(new Date(when.value));
        day = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
      }
      if (!isLocalDay(day)) return null;
      if (first <= day && day <= last) items.push(item);
    }
  } catch {
    return null;
  }
  return { items, skipped: preview.skipped };
}

const AGENDA_LIMIT = 10;
const MAX_CALENDAR_SEARCH = 240;
const searchableTitle = (value: string) => value.normalize('NFC').toLowerCase().normalize('NFC');
function attachPreviewFind(list: HTMLElement, items: CalendarPreview['items'], mayFind: () => boolean): HTMLElement {
  const tools = document.createElement('div');
  if (!items.length) return tools;
  const rows = Array.from(list.children);
  const label = document.createElement('label');
  label.htmlFor = 'calendar-preview-search';
  label.textContent = 'Find in file preview';
  const input = document.createElement('input');
  input.id = label.htmlFor;
  input.type = 'search';
  input.maxLength = MAX_CALENDAR_SEARCH;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-describedby', 'calendar-preview-find-help');
  const help = document.createElement('p');
  help.id = 'calendar-preview-find-help';
  help.textContent = 'Enter goes to a match. Escape from the item returns to search.';
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.textContent = 'Clear';
  clear.setAttribute('aria-label', 'Clear title search');
  const next = document.createElement('button');
  next.type = 'button';
  next.textContent = 'Go to match';
  next.setAttribute('aria-controls', list.id);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const available = () => tools.isConnected && mayFind();
  let matches: Element[] = [];
  let cursor = 0;
  let focused: HTMLElement | undefined;
  const draw = () => {
    const value = input.value;
    const query = value.length <= MAX_CALENDAR_SEARCH ? searchableTitle(value.trim()) : null;
    matches = query ? rows.filter((_, i) => searchableTitle(items[i]?.title ?? '').includes(query)) : [];
    cursor = 0;
    clear.disabled = !value;
    next.disabled = matches.length === 0;
    status.textContent = query === null ? 'Search with up to 240 characters.' : !query ? '' : matches.length
      ? `${matches.length} of ${rows.length} preview titles match. All items remain in the preview.`
      : 'No preview titles match. All items remain in the preview.';
  };
  const returnToFind = (event: KeyboardEvent) => {
    if (!event.isTrusted || event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
        event.target !== focused || !available()) return;
    event.preventDefault();
    input.focus();
  };
  const advance = () => {
    if (!available() || next.disabled) return;
    const row = matches[cursor];
    if (!(row instanceof HTMLLIElement) || row.parentElement !== list || row.closest('[hidden], [inert]')) return;
    const index = cursor;
    cursor = (cursor + 1) % matches.length;
    focused?.removeEventListener('keydown', returnToFind);
    focused = row;
    row.addEventListener('keydown', returnToFind);
    row.tabIndex = -1;
    status.textContent = `Preview match ${index + 1} of ${matches.length}.`;
    row.focus();
  };
  input.addEventListener('input', () => { if (available()) draw(); });
  clear.addEventListener('click', event => {
    if (!event.isTrusted || !available() || clear.disabled) return;
    input.value = '';
    draw();
    input.focus();
  });
  next.addEventListener('click', event => { if (event.isTrusted) advance(); });
  input.addEventListener('keydown', event => {
    if (!event.isTrusted || event.key !== 'Enter' || event.isComposing || event.repeat) return;
    event.preventDefault();
    advance();
  });
  tools.append(label, input, ' ', clear, ' ', next, help, status);
  draw();
  list.before(tools);
  return tools;
}

export type SavedFileDeadlineScope = 'hidden' | 'reading' | 'none' | 'unavailable' | ReadonlyMap<string, number>;

// All-day and floating dates stay as written. Offset-bearing instants use
// this browser's day, not UTC or the source calendar's day.
function calendarLocalTime(item: ImportedItem) {
  const { when } = item;
  if (when.kind === 'instant') {
    const date = new Date(when.value);
    if (!Number.isFinite(date.getTime())) return null;
    return { day: localDay(date), clock: [date.getHours(), date.getMinutes()]
      .map(value => String(value).padStart(2, '0')).join(':') };
  }
  const day = when.value.slice(0, 10);
  if (!isLocalDay(day)) return null;
  return { day, clock: when.kind === 'floating' ? when.value.slice(11, 16) : '' };
}

const deadlineLocalTime = (item: ImportedItem) => item.kind === 'deadline' ? calendarLocalTime(item) : null;

export function savedFileDeadlineCounts(items: readonly ImportedItem[]): ReadonlyMap<string, number> | null {
  if (items.length > MAX_CALENDAR_ITEMS) return null;
  const byDay = new Map<string, number>();
  for (const item of items) {
    const timing = deadlineLocalTime(item);
    if (timing) byDay.set(timing.day, (byDay.get(timing.day) ?? 0) + 1);
  }
  return byDay;
}
function savedCalendarStarts(items: readonly ImportedItem[], now: Date, kind: ImportedItem['kind']) {
  const first = localDay(now);
  const last = localDay(now, 6);
  const rows = items.flatMap((item, sourceIndex) => {
    if (item.kind !== kind) return [];
    const timing = calendarLocalTime(item);
    if (!timing || timing.day < first || timing.day > last) return [];
    return [{ title: item.title, ...timing, kind: item.when.kind, sourceIndex }];
  });
  // Equal local dates and minutes preserve the normalized snapshot's order.
  rows.sort((a, b) => a.day.localeCompare(b.day) || a.clock.localeCompare(b.clock));
  return { first, last, rows: rows.slice(0, AGENDA_LIMIT), additional: Math.max(0, rows.length - AGENDA_LIMIT) };
}

export function savedCalendarDeadlines(items: readonly ImportedItem[], now: Date) {
  return savedCalendarStarts(items, now, 'deadline');
}

export function savedCalendarEvents(items: readonly ImportedItem[], now: Date) {
  return savedCalendarStarts(items, now, 'event');
}

function wireSavedCalendarAgenda(receiveCounts: (scope: SavedFileDeadlineScope) => void,
  sourceRow: (source: SavedCalendar, sourceIndex: number) => HTMLLIElement | null, mayFindSource: () => boolean,
  revealSource: (row: HTMLLIElement) => void) {
  const panel = document.getElementById('saved-calendar-agenda');
  const status = document.getElementById('saved-calendar-agenda-status');
  const imported = document.getElementById('saved-calendar-agenda-imported');
  const list = document.getElementById('saved-calendar-agenda-items');
  const recheck = document.querySelector<HTMLButtonElement>('#saved-calendar-agenda-recheck');
  const events = document.querySelector<HTMLDetailsElement>('#saved-calendar-events');
  const eventsSummary = events?.querySelector('summary');
  const eventsStatus = document.getElementById('saved-calendar-events-status');
  const eventsList = document.getElementById('saved-calendar-events-items');
  if (!panel || !status || !imported || !list || !recheck || !events || !eventsSummary || !eventsStatus || !eventsList) return null;

  let snapshot: SavedCalendar | null | undefined;
  const formatTimestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const agendaRows = (shown: SavedCalendar, rows: ReturnType<typeof savedCalendarStarts>['rows'],
    targetList: HTMLElement, action: 'Due' | 'Starts') => rows.map(({ title, day, clock, kind, sourceIndex }) => {
    const li = document.createElement('li');
    const timing = kind === 'date' ? `${day} (all day)` :
      `${day} ${clock}` + (kind === 'floating' ? ' (no time zone in file)' : '');
    const text = `${title} · ${action} ${timing}`;
    const target = sourceRow(shown, sourceIndex);
    if (!target) { li.textContent = text; return li; }
    const label = document.createElement('span');
    label.textContent = text;
    const find = document.createElement('button');
    find.type = 'button';
    find.textContent = 'Find calendar source';
    find.setAttribute('aria-label', `Find calendar source: ${title}, ${action.toLowerCase()} ${timing}`);
    find.addEventListener('click', event => {
      if (!event.isTrusted || panel.hidden || document.visibilityState !== 'visible' || snapshot !== shown ||
        !targetList.contains(find) || (action === 'Starts' && (events.hidden || !events.open)) ||
        !mayFindSource() || sourceRow(shown, sourceIndex) !== target) return;
      revealSource(target);
      target.tabIndex = -1;
      target.focus();
    });
    li.append(label, ' · ', find);
    return li;
  });
  const resetEvents = (available: boolean) => {
    events.hidden = !available;
    events.open = false;
    eventsStatus.textContent = '';
    eventsList.replaceChildren();
  };
  const drawEvents = (now = new Date()) => {
    if (panel.hidden || events.hidden || !events.open || !snapshot) {
      eventsStatus.textContent = '';
      eventsList.replaceChildren();
      return;
    }
    const shown = snapshot;
    const { first, last, rows, additional } = savedCalendarEvents(shown.items, now);
    const count = rows.length === 0 ? 'No saved calendar event starts' :
      `Showing ${rows.length} saved calendar event start${rows.length === 1 ? '' : 's'}` + (additional ? ` (${additional} more in Calendar files)` : '');
    eventsStatus.textContent = `${count} from ${first} through ${last}.`;
    eventsList.replaceChildren(...agendaRows(shown, rows, eventsList, 'Starts'));
  };
  const draw = () => {
    if (panel.hidden || !snapshot) return;
    const shown = snapshot;
    const now = new Date();
    const { first, last, rows, additional } = savedCalendarDeadlines(shown.items, now);
    status.textContent = (rows.length === 0 ? 'No saved calendar deadlines' :
      `Showing ${rows.length} saved calendar deadline(s)` + (additional ? ` (${additional} more in Calendar files)` : '')) +
      ` from ${first} through ${last}.`;
    list.replaceChildren(...agendaRows(shown, rows, list, 'Due'));
    drawEvents(now);
    receiveCounts(savedFileDeadlineCounts(snapshot.items) ?? 'unavailable');
  };
  eventsSummary.addEventListener('click', event => {
    if (panel.hidden || events.hidden || !snapshot || document.visibilityState !== 'visible') event.preventDefault();
  });
  events.addEventListener('toggle', () => drawEvents());
  recheck.addEventListener('click', draw);
  return {
    show(visible: boolean) {
      panel.hidden = !visible;
      snapshot = undefined;
      resetEvents(false);
      recheck.disabled = true;
      list.replaceChildren();
      imported.replaceChildren();
      status.textContent = visible ? 'Reading the saved calendar on this browser…' : '';
      receiveCounts(visible ? 'reading' : 'hidden');
    },
    unavailable() {
      if (panel.hidden) return;
      snapshot = undefined;
      resetEvents(false);
      recheck.disabled = true;
      list.replaceChildren();
      imported.replaceChildren();
      status.textContent = 'This tab could not verify the saved calendar. Review Calendar files.';
      receiveCounts('unavailable');
    },
    set(value: SavedCalendar | null) {
      if (panel.hidden) return;
      snapshot = value;
      resetEvents(value !== null);
      recheck.disabled = !value;
      imported.replaceChildren();
      if (!value) {
        list.replaceChildren();
        status.textContent = 'No saved calendar to show.';
        receiveCounts('none');
        return;
      }
      const time = document.createElement('time');
      time.dateTime = new Date(value.importedAt).toISOString();
      time.textContent = formatTimestamp.format(value.importedAt);
      imported.append('Imported ', time);
      draw();
    },
  };
}

export function wireCalendarPreview(prepare: PrepareCalendarDeadline, receiveCounts: (scope: SavedFileDeadlineScope) => void,
  avoid: (interval: TemporaryCalendarConflict) => boolean, clearAvoidance: () => void,
  avoidWeekly: (exclusion: ReviewedCalendarExclusion) => boolean) {
  const section = document.getElementById('calendar-preview');
  const input = document.querySelector<HTMLInputElement>('#calendar-file');
  const status = document.getElementById('calendar-status');
  const list = document.getElementById('calendar-items');
  const save = document.querySelector<HTMLButtonElement>('#calendar-save');
  const clear = document.querySelector<HTMLButtonElement>('#calendar-clear-preview');
  const compare = document.querySelector<HTMLButtonElement>('#calendar-compare');
  const comparison = document.getElementById('calendar-comparison');
  const retention = document.getElementById('calendar-retention');
  const retentionDates = document.getElementById('calendar-retention-dates');
  const useRange = document.querySelector<HTMLInputElement>('#calendar-use-range');
  const first = document.querySelector<HTMLInputElement>('#calendar-range-start');
  const last = document.querySelector<HTMLInputElement>('#calendar-range-end');
  const reviewRange = document.querySelector<HTMLButtonElement>('#calendar-review-range');
  const retentionStatus = document.getElementById('calendar-retention-status');
  const remove = document.querySelector<HTMLButtonElement>('#calendar-remove');
  const review = document.getElementById('calendar-remove-review');
  const confirmRemoval = document.querySelector<HTMLButtonElement>('#calendar-remove-confirm');
  const cancelRemoval = document.querySelector<HTMLButtonElement>('#calendar-remove-cancel');
  const savedMeta = document.getElementById('calendar-saved-meta');
  const savedItems = document.getElementById('calendar-saved-items');
  const storageStatus = document.getElementById('calendar-storage-status');
  const reviewSaved = document.querySelector<HTMLButtonElement>('#calendar-review-saved');
  if (!section || !input || !status || !list || !save || !clear || !compare || !comparison || !remove || !review || !confirmRemoval ||
    !cancelRemoval || !savedMeta || !savedItems || !storageStatus || !reviewSaved ||
    !retention || !retentionDates || !useRange || !first || !last || !reviewRange || !retentionStatus) {
    return { show: (_visible: boolean) => {}, currentCanvasWeekExclusions: (_now: Date): readonly ReviewedCalendarExclusion[] => [] };
  }

  const findTools = document.createElement('div');
  findTools.hidden = true;
  const findLabel = document.createElement('label');
  findLabel.htmlFor = 'calendar-saved-search';
  findLabel.textContent = 'Find in saved calendar';
  const findInput = document.createElement('input');
  findInput.id = findLabel.htmlFor;
  findInput.type = 'search';
  findInput.maxLength = MAX_CALENDAR_SEARCH;
  findInput.autocomplete = 'off';
  findInput.spellcheck = false;
  findInput.setAttribute('aria-controls', savedItems.id);
  const clearFind = document.createElement('button');
  clearFind.type = 'button';
  clearFind.textContent = 'Clear calendar search';
  const findStatus = document.createElement('div');
  findStatus.setAttribute('role', 'status');
  findTools.append(findLabel, findInput, ' ', clearFind);
  savedItems.before(findTools, findStatus);

  const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let change = 0;
  let access = 0;
  let busy = false;
  let ready = false;
  let preview: CalendarPreview | undefined;
  let previewFile: File | undefined;
  let previewFind: HTMLElement | undefined;
  let reviewedRange: { first: string; last: string; preview: CalendarPreview; selected: CalendarPreview } | null = null;
  const scopeToSave = () => !useRange.checked ? preview :
    reviewedRange && reviewedRange.preview === preview && reviewedRange.first === first.value &&
      reviewedRange.last === last.value && !first.validity.badInput && !last.validity.badInput ? reviewedRange.selected : undefined;
  const closeComparison = () => {
    comparison.hidden = true;
    comparison.replaceChildren();
    compare.setAttribute('aria-expanded', 'false');
  };
  const clearRangeReview = () => {
    reviewedRange = null;
    for (const marker of list.querySelectorAll('[data-calendar-retention]')) marker.remove();
    closeComparison();
  };
  type CanvasSelection = { control: HTMLButtonElement; exclusion: ReviewedCalendarExclusion };
  let canvasSelections: readonly CanvasSelection[] = [];
  let canvasExclusions: readonly ReviewedCalendarExclusion[] = [];
  const setCanvasSelections = (next: readonly CanvasSelection[]) => {
    if (canvasSelections.length === next.length && canvasSelections.every((item, index) => item === next[index])) return;
    for (const item of canvasSelections) if (!next.includes(item)) item.control.setAttribute('aria-pressed', 'false');
    for (const item of next) item.control.setAttribute('aria-pressed', 'true');
    canvasSelections = next;
    canvasExclusions = next.map(item => item.exclusion);
    document.dispatchEvent(new Event('symind-canvas-week-calendar'));
  };
  const currentCanvasWeekExclusions = (now: Date) =>
    canvasExclusions.every(item => item.isCurrent(now)) ? canvasExclusions : [];
  const pruneCanvasSelections = (now: Date) =>
    setCanvasSelections(canvasSelections.filter(item => item.exclusion.isCurrent(now)));
  document.addEventListener('focusin', () => pruneCanvasSelections(new Date()));
  const resetPreview = () => {
    setCanvasSelections([]);
    clearRangeReview();
    useRange.checked = false;
    first.value = last.value = '';
    retentionStatus.textContent = '';
    if (timedReview?.scope === 'preview') closeTimedReview();
    previewFind?.remove();
    previewFind = undefined;
    preview = undefined;
    previewFile = undefined;
    list.replaceChildren();
  };
  let saved: SavedCalendar | null = null;
  let reviewedRemoval: SavedCalendar | null = null;
  let staleSource = false;
  let savedRows: Element[] = [];
  let revealedRow: HTMLLIElement | null = null;
  type TimedReviewScope = 'saved' | 'preview';
  let timedReview: { scope: TimedReviewScope; trigger: HTMLButtonElement; region: HTMLElement; confirm: HTMLButtonElement } | null = null;
  const closeTimedReview = (restoreFocus = false) => {
    if (!timedReview) return;
    const { scope, trigger, region, confirm } = timedReview;
    timedReview = null;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    region.remove();
    if (scope === 'saved' && confirm.getAttribute('aria-disabled') === 'true' &&
        storageStatus.textContent === 'Checking the saved calendar on this browser…') {
      storageStatus.textContent = 'Timed deadline review closed. Nothing was copied.';
    }
    if (restoreFocus && (scope === 'saved' ? savedItems : list).contains(trigger)) trigger.focus();
  };
  const clearHiddenReviews = () => { closeTimedReview(); closeComparison(); };
  window.addEventListener('pagehide', clearHiddenReviews);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearHiddenReviews(); });
  const resetFind = () => {
    findInput.value = '';
    revealedRow = null;
  };
  const drawFind = () => {
    const available = !section.hidden && !staleSource && saved !== null && savedRows.length <= MAX_CALENDAR_ITEMS;
    const total = available ? savedRows.length : 0;
    const removing = reviewedRemoval !== null;
    const value = findInput.value;
    const query = value.length <= MAX_CALENDAR_SEARCH ? searchableTitle(value) : null;
    let matches = 0;
    let extra = false;
    findTools.hidden = total === 0;
    findInput.disabled = busy || removing;
    clearFind.disabled = busy || removing || !value;
    if (available && saved) {
      for (const [index, row] of savedRows.entries()) {
        const matchesQuery = query !== null && (!query || searchableTitle(saved.items[index]?.title ?? '').includes(query));
        if (matchesQuery) matches++;
        if (row === revealedRow && !matchesQuery) extra = true;
        row.toggleAttribute('hidden', !removing && !matchesQuery && row !== revealedRow);
      }
    }
    const text = !available ? '' : removing
      ? 'Showing the entire saved copy for removal, regardless of your search.'
      : total === 0 ? 'The saved calendar has no items.'
      : query === null ? 'Search with up to 240 characters.'
      : !query ? ''
      : (matches ? `Showing ${matches} of ${total} saved calendar items.` : 'No saved calendar titles match your search.') +
        (extra ? ' Also showing the item opened from Today.' : '');
    if (findStatus.textContent !== text) findStatus.textContent = text;
  };
  findInput.addEventListener('input', () => {
    if (findTools.hidden || findInput.disabled || section.hidden) return;
    closeTimedReview();
    revealedRow = null;
    drawFind();
  });
  clearFind.addEventListener('click', () => {
    if (findTools.hidden || clearFind.disabled || section.hidden) return;
    closeTimedReview();
    resetFind();
    drawFind();
    findInput.focus();
  });
  const agenda = wireSavedCalendarAgenda(receiveCounts, (source, index) => {
    // Only navigate to a row already rendered by the reviewed Calendar files surface.
    // Today never receives or displays its URL.
    const row = savedRows[index];
    return !section.hidden && !staleSource && saved === source && row instanceof HTMLLIElement &&
      savedItems.contains(row) && row.querySelector('a[target="_blank"][rel="noopener noreferrer"]') ? row : null;
  }, () => !busy && !reviewedRemoval, row => {
    const next = row.hidden || row === revealedRow ? row : null;
    if (next !== revealedRow) {
      revealedRow = next;
      drawFind();
    }
  });
  const mayCompare = () => !section.hidden && ready && !busy && !staleSource && !reviewedRemoval &&
    saved !== null && saved.items.length <= MAX_CALENDAR_ITEMS && !!scopeToSave()?.items.length &&
    input.files?.[0] === previewFile;
  const controls = () => {
    retention.hidden = !preview?.items.length;
    retentionDates.hidden = !useRange.checked;
    useRange.disabled = first.disabled = last.disabled = reviewRange.disabled = busy;
    compare.hidden = !mayCompare();
    if (compare.hidden) closeComparison();
    save.textContent = saved ? 'Replace saved calendar' : 'Save calendar on this browser';
    save.disabled = !ready || busy || staleSource || !scopeToSave()?.items.length;
    clear.hidden = !input.files?.length;
    clear.disabled = busy;
    remove.hidden = saved === null;
    remove.disabled = busy || staleSource;
    reviewSaved.hidden = !staleSource;
    reviewSaved.disabled = busy || !staleSource;
    review.hidden = reviewedRemoval === null;
    confirmRemoval.disabled = busy;
    cancelRemoval.disabled = busy;
    input.disabled = busy;
    drawFind();
  };
  const visibleSavedAction = (control: HTMLButtonElement) =>
    savedItems.contains(control) && !control.closest('li[hidden]');
  const useSavedDeadline = async (control: HTMLButtonElement, source: SavedCalendar, title: string, date: string,
    reviewStillCurrent = () => true) => {
    if (section.hidden || document.visibilityState !== 'visible' || !visibleSavedAction(control) ||
      busy || staleSource || reviewedRemoval || saved !== source || source.items.length > MAX_CALENDAR_ITEMS ||
        !reviewStillCurrent()) return;
    const session = access;
    let focusReview = false;
    busy = true;
    controls();
    storageStatus.textContent = 'Checking the saved calendar on this browser…';
    try {
      // Verify only on an explicit Use action. Another tab may have replaced
      // or deleted the single saved snapshot since these rows were rendered.
      const current = await calendarStorage(window.indexedDB).read();
      if (session !== access || section.hidden || document.visibilityState !== 'visible' ||
        !visibleSavedAction(control) || saved !== source) return;
      if (!reviewStillCurrent()) {
        storageStatus.textContent = 'Timed deadline review is no longer current. Nothing was copied.';
        return;
      }
      if (!current || current.items.length > MAX_CALENDAR_ITEMS || JSON.stringify(current) !== JSON.stringify(source)) {
        staleSource = true;
        focusReview = document.activeElement === control;
        closeTimedReview();
        savedMeta.textContent = 'The last-loaded calendar is out of date.';
        savedItems.replaceChildren();
        resetFind();
        agenda?.unavailable();
        storageStatus.textContent = 'The saved calendar changed. Review it again before copying a deadline. Nothing was copied.';
        return;
      }
      const outcome = prepare(title, date);
      storageStatus.textContent = outcome === 'prepared' ? 'Title and date copied. No draft has been saved.' :
        outcome === 'dirty' ? 'Your manual planner already has unfinished input. Nothing was changed.' :
          'The manual planner is not ready to accept this deadline. Nothing was changed.';
      return outcome;
    } catch {
      if (session === access) {
        agenda?.unavailable();
        storageStatus.textContent = 'Could not check the saved calendar. Nothing was copied.';
      }
    } finally {
      if (session === access) {
        busy = false;
        controls();
        if (focusReview && staleSource && document.visibilityState === 'visible') reviewSaved.focus();
      }
    }
  };
  const reviewInstant = (trigger: HTMLButtonElement, item: ImportedItem, scope: TimedReviewScope,
    sourceCurrent: (control: HTMLButtonElement) => boolean,
    copy: (confirm: HTMLButtonElement, day: string, reviewCurrent: () => boolean) =>
      ReturnType<PrepareCalendarDeadline> | Promise<ReturnType<PrepareCalendarDeadline> | undefined>) => {
    if (section.hidden || busy || reviewedRemoval || document.visibilityState !== 'visible' ||
        !sourceCurrent(trigger) || item.kind !== 'deadline' || item.when.kind !== 'instant' ||
        (scope === 'preview' && item.when.timeZone !== 'UTC')) return;
    if (timedReview?.trigger === trigger) { closeTimedReview(true); return; }
    const instant = item.when.value;
    const day = deadlineLocalTime(item)?.day;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!day || !isLocalDay(day) || !zone) return;
    closeTimedReview();

    const prefix = scope === 'saved' ? 'saved-calendar-timed' : 'preview-calendar-timed';
    const reviewStatus = scope === 'saved' ? storageStatus : status;
    const region = document.createElement('section');
    region.id = prefix + '-review';
    region.className = 'desk-feed-card';
    const heading = document.createElement('h4');
    heading.id = prefix + '-title';
    heading.textContent = 'Review date-only calendar draft';
    region.setAttribute('aria-labelledby', heading.id);
    const due = document.createElement('p');
    const exact = document.createElement('time');
    exact.dateTime = instant;
    exact.textContent = instant;
    due.append('Exact due time (UTC): ', exact);
    const conversion = document.createElement('p');
    conversion.id = prefix + '-date';
    conversion.textContent = `Use ${day} (this browser: ${zone}) as the manual due date. ` +
      'The due time, time zone and source link will not be copied. Nothing is saved until you choose Add draft.';
    const actions = document.createElement('div');
    actions.className = 'draft-controls';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel calendar draft review';
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.textContent = 'Copy date-only calendar draft';
    confirm.setAttribute('aria-describedby', conversion.id);
    actions.append(cancel, confirm);
    region.append(heading);
    if (scope === 'preview') {
      const title = document.createElement('p');
      title.textContent = 'Deadline: ' + item.title;
      region.append(title);
    }
    region.append(due, conversion, actions);
    const current = { scope, trigger, region, confirm };
    timedReview = current;
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', region.id);
    trigger.parentElement?.append(region);
    cancel.focus();
    const sameDay = () => Intl.DateTimeFormat().resolvedOptions().timeZone === zone && deadlineLocalTime(item)?.day === day;
    const currentReview = () => timedReview === current && sourceCurrent(trigger) && sourceCurrent(confirm) && sameDay();
    cancel.addEventListener('click', () => { if (timedReview === current) closeTimedReview(true); });
    confirm.addEventListener('click', async event => {
      if (!event.isTrusted || timedReview !== current || section.hidden || busy || reviewedRemoval ||
          document.visibilityState !== 'visible' || !sourceCurrent(confirm) || !sourceCurrent(trigger)) return;
      if (!currentReview()) {
        closeTimedReview(true);
        reviewStatus.textContent = 'The browser time zone changed. Review this deadline again. Nothing was copied.';
        return;
      }
      if (scope === 'saved') confirm.setAttribute('aria-disabled', 'true');
      const outcome = await copy(confirm, day, currentReview);
      if (timedReview !== current) return;
      if (outcome === 'prepared') closeTimedReview();
      else confirm.removeAttribute('aria-disabled');
    });
  };

  const showSaved = (value: SavedCalendar | null) => {
    closeTimedReview();
    closeComparison();
    const rows = value ? render(value.items, (control, item) => {
      if (item.when.kind === 'date') {
        if (busy) return;
        closeTimedReview();
        void useSavedDeadline(control, value, item.title, item.when.value);
      } else reviewInstant(control, item, 'saved', button => !staleSource && saved === value &&
        visibleSavedAction(button), (confirm, day, current) => useSavedDeadline(confirm, value, item.title, day, current));
    }) : null;
    saved = value;
    staleSource = false;
    reviewedRemoval = null;
    savedRows = rows ? [...rows.children] : [];
    resetFind();
    savedMeta.replaceChildren();
    savedItems.replaceChildren();
    if (!value || !rows) {
      savedMeta.textContent = 'No calendar saved in this browser.';
      agenda?.set(null);
      return;
    }
    const time = document.createElement('time');
    time.dateTime = new Date(value.importedAt).toISOString();
    time.textContent = timestamp.format(value.importedAt);
    savedMeta.append('Imported ', time, ` · ${counts(value)}`);
    savedItems.append(rows);
    agenda?.set(value);
  };

  reviewSaved.addEventListener('click', async () => {
    const available = () => staleSource && !section.hidden && document.visibilityState === 'visible' &&
      section.contains(reviewSaved);
    if (!available() || busy || reviewSaved.hidden || reviewSaved.disabled) return;
    const session = access;
    const restoreFocus = document.activeElement === reviewSaved;
    busy = true;
    controls();
    storageStatus.textContent = 'Reading the saved calendar on this browser…';
    try {
      const current = await calendarStorage(window.indexedDB).read();
      if (session !== access || !available()) return;
      if (current && (!Array.isArray(current.items) || current.items.length > MAX_CALENDAR_ITEMS ||
        !Number.isFinite(new Date(current.importedAt).getTime()))) throw new Error('Saved calendar is invalid.');
      const focused = document.activeElement;
      showSaved(current);
      storageStatus.textContent = current
        ? 'Saved calendar reviewed. Nothing was copied or changed.'
        : 'No saved calendar remains in this browser. Nothing was copied or changed.';
      if (restoreFocus && (focused === reviewSaved || focused === document.body)) storageStatus.focus();
    } catch {
      if (session === access && available()) storageStatus.textContent = 'Could not review calendar storage. Nothing was copied or changed.';
    } finally {
      if (session === access) {
        busy = false;
        controls();
        if (staleSource && !section.hidden && document.visibilityState !== 'visible') {
          storageStatus.textContent = 'Review the saved calendar again in this tab. Nothing was copied or changed.';
        }
      }
    }
  });

  input.addEventListener('change', async () => {
    const attempt = ++change;
    closeTimedReview();
    const file = input.files?.[0];
    clearAvoidance();
    resetPreview();
    status.textContent = '';
    controls();
    if (section.hidden || !file) return;
    if (file.size > MAX_CALENDAR_BYTES) {
      status.textContent = 'Choose a calendar file of 256 KiB or less.';
      return;
    }
    status.textContent = 'Reading the file on this device…';
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (attempt !== change) return;
      const result = previewCalendar(bytes);
      const weeklySource = {};
      const weeklyIdentities = new WeakMap<HTMLButtonElement, object>();
      const livePreviewRow = (control: HTMLButtonElement) => attempt === change && preview === result &&
        input.files?.[0] === file && !busy && !section.hidden && document.visibilityState === 'visible' &&
        list.contains(control) && !control.closest('[hidden], [inert]');
      const copyPreview = (title: string, day: string) => {
        const outcome = prepare(title, day);
        status.textContent = outcome === 'prepared' ? 'Title and date copied from the preview. No draft has been saved.' :
          outcome === 'dirty' ? 'Your manual planner already has unfinished input. Nothing was changed.' :
            'The manual planner is not ready to accept this deadline. Nothing was changed.';
        return outcome;
      };
      list.replaceChildren(render(result.items, (control, item) => {
        if (!livePreviewRow(control) || item.kind !== 'deadline') return;
        if (item.when.kind === 'date') {
          if (timedReview?.scope === 'preview') closeTimedReview();
          copyPreview(item.title, item.when.value);
        } else reviewInstant(control, item, 'preview', livePreviewRow, (_confirm, day) => copyPreview(item.title, day));
      }, true, (control, item, target) => {
        const currentSource = () => livePreviewRow(control);
        if (!currentSource()) return;
        const timing = { kind: item.kind, when: item.when, noAvailability: item.noAvailability,
          explicitUtcEnd: item.explicitUtcEnd, explicitNamedEnd: item.explicitNamedEnd, utcDurationEnd: item.utcDurationEnd };
        const interval = temporaryCalendarConflict(timing, new Date());
        const dates = { kind: item.kind, when: item.when, noAvailability: item.noAvailability,
          allDayLastDate: item.allDayLastDate };
        if (target === 'slot') {
          if (item.explicitNamedEnd || !interval || !avoid(interval)) {
            status.textContent = 'This time cannot be used in the study-slot finder right now. Nothing was saved.';
          }
          return;
        }
        const allDay = temporaryAllDayDates(dates, new Date());
        const isCurrent = (now: Date) => {
          if (!currentSource()) return false;
          if (allDay) {
            const live = temporaryAllDayDates(dates, now);
            return live?.day === allDay.day && live.lastDay === allDay.lastDay;
          }
          if (!interval) return false;
          const live = temporaryCalendarConflict(timing, now);
          return !!live && live.day === interval.day && live.endDay === interval.endDay &&
            live.start === interval.start && live.end === interval.end;
        };
        const identity = weeklyIdentities.get(control) ?? {};
        weeklyIdentities.set(control, identity);
        const exclusion = allDay ?? interval;
        if (target === 'canvas-week') {
          const now = new Date();
          pruneCanvasSelections(now);
          if (canvasSelections.some(item => item.control === control)) {
            setCanvasSelections(canvasSelections.filter(item => item.control !== control));
            status.textContent = 'Temporary calendar time removed from Canvas week. Nothing was saved.';
          } else if (exclusion && isCurrent(now)) {
            if (canvasSelections.length >= MAX_WEEK_CALENDAR_EXCLUSIONS) {
              status.textContent = 'Canvas week keeps up to two calendar times. Remove one before choosing another. Nothing was saved.';
            } else {
              setCanvasSelections([...canvasSelections, { control,
                exclusion: { interval: exclusion, isCurrent, source: weeklySource, identity } }]);
              status.textContent = `${canvasSelections.length} temporary calendar time(s) ready for Canvas week. Nothing was saved.`;
            }
          } else {
            status.textContent = 'This time is no longer current. Nothing was set aside or saved.';
          }
          return;
        }
        if (!exclusion || !avoidWeekly({ interval: exclusion, isCurrent, source: weeklySource, identity })) {
          status.textContent = 'Could not add this time. The weekly preview keeps up to two exclusions. Nothing was saved.';
        }
      }));
      status.textContent = counts(result);
      preview = result;
      previewFile = file;
      previewFind = attachPreviewFind(list, result.items, () => attempt === change && preview === result &&
        input.files?.[0] === file && !busy && !section.hidden && document.visibilityState === 'visible');
      controls();
    } catch (error) {
      if (attempt === change) status.textContent = error instanceof Error ? error.message : 'Unable to read this file.';
    }
  });

  const reviewableRange = () => !section.hidden && !retention.hidden && !busy && !!preview &&
    input.files?.[0] === previewFile && document.visibilityState === 'visible';
  const changeRange = (event: Event) => {
    // Any date input update can invalidate a review, but only deliberate
    // native checkbox and review actions can change or confirm its scope.
    if (!reviewableRange() || (event.currentTarget === useRange && !event.isTrusted)) return;
    clearRangeReview();
    retentionStatus.textContent = useRange.checked ? 'Review the date range before saving.' :
      'The next save will keep the full file preview.';
    controls();
  };
  useRange.addEventListener('change', changeRange);
  for (const field of [first, last]) field.addEventListener('input', changeRange);
  reviewRange.addEventListener('click', event => {
    if (!event.isTrusted || !reviewableRange() || !useRange.checked || !preview ||
        !section.contains(reviewRange) || reviewRange.closest('[hidden], [inert]')) return;
    clearRangeReview();
    const selected = first.validity.badInput || last.validity.badInput ? null : calendarRetentionRange(preview, first.value, last.value);
    if (!selected) retentionStatus.textContent = 'Choose a valid first and last date in order. Nothing was saved.';
    else if (!selected.items.length) retentionStatus.textContent = 'No items are in that range. Nothing can be saved.';
    else {
      reviewedRange = { first: first.value, last: last.value, preview, selected };
      const kept = new Set(selected.items);
      for (const [index, item] of preview.items.entries()) {
        const marker = document.createElement('span');
        marker.dataset.calendarRetention = '';
        marker.textContent = kept.has(item) ? ' · Keep' : ' · Omit';
        list.children[index]?.append(marker);
      }
      retentionStatus.textContent = `Keep ${selected.items.length} · Omit ${preview.items.length - selected.items.length} · ${first.value} through ${last.value}. Nothing was saved.`;
    }
    controls();
  });

  compare.addEventListener('click', event => {
    const selected = scopeToSave();
    if (!event.isTrusted || !mayCompare() || !saved || !selected || !section.contains(compare) ||
      compare.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
    if (!comparison.hidden) { closeComparison(); return; }
    const difference = compareCalendarReplacement(saved.items, selected.items);
    if (!difference) return;
    const heading = document.createElement('h4');
    heading.textContent = 'Compared with the calendar last loaded in this tab';
    const summary = document.createElement('p');
    summary.setAttribute('role', 'status');
    summary.textContent = `${difference.added.total} added · ${difference.removed.total} removed · ${difference.unchanged} unchanged.`;
    const help = document.createElement('p');
    help.textContent = 'Only saved item fields are compared. Exact times or source links can differ even when labels look the same. Nothing changes unless you choose Replace.';
    comparison.append(heading, summary, help);
    for (const [name, rows] of [['Added', difference.added], ['Removed', difference.removed]] as const) {
      if (!rows.total) continue;
      const title = document.createElement('h5');
      title.textContent = rows.total > rows.shown.length
        ? `${name} (showing ${rows.shown.length} of ${rows.total})` : name;
      const items = document.createElement('ul');
      for (const item of rows.shown) {
        const row = document.createElement('li');
        row.textContent = `${item.kind === 'deadline' ? 'Deadline' : 'Event'}: ${item.title} · ${label(item.when)}`;
        items.append(row);
      }
      comparison.append(title, items);
    }
    comparison.hidden = false;
    compare.setAttribute('aria-expanded', 'true');
  });

  clear.addEventListener('click', () => {
    if (section.hidden || busy || !input.files?.length) return;
    closeTimedReview();
    change++;
    clearAvoidance();
    resetPreview();
    input.value = '';
    status.textContent = 'Preview cleared. Nothing was saved or removed.';
    if (document.activeElement === clear) input.focus();
    controls();
  });

  async function store(operation: (db: ReturnType<typeof calendarStorage>) => Promise<SavedCalendar | null>,
    message: string | (() => string)) {
    if (section?.hidden || !storageStatus || busy) return;
    const session = access;
    busy = true;
    controls();
    storageStatus.textContent = '';
    try {
      const value = await operation(calendarStorage(window.indexedDB));
      if (session !== access) return;
      showSaved(value);
      storageStatus.textContent = typeof message === 'string' ? message : message();
      ready = true;
    } catch {
      if (session === access) {
        if (!saved) agenda?.unavailable();
        storageStatus.textContent = 'Calendar storage is unavailable. You can still preview files.';
      }
    } finally {
      if (session === access) { busy = false; controls(); }
    }
  }

  save.addEventListener('click', () => {
    const selected = scopeToSave();
    const selectedFile = input.files?.[0];
    if (!selected || !selectedFile || selectedFile !== previewFile || save.disabled) return;
    const expected = saved;
    const selection = change;
    const session = access;
    const mayWrite = () => session === access && !section.hidden && saved === expected && change === selection &&
      scopeToSave() === selected && input.files?.[0] === selectedFile;
    let message = 'The calendar selection changed. This tab did not save anything.';
    void store(async db => {
      const result = await db.save(selected, expected, mayWrite);
      if (result.kind === 'stale') return saved;
      if (result.kind === 'changed') {
        message = 'The saved calendar changed in another tab. This tab did not save anything. ' +
          'Review the current saved copy and choose Save or Replace again.';
        return result.current;
      }
      message = 'Calendar saved on this browser.';
      if (mayWrite()) {
        clearAvoidance();
        resetPreview();
        input.value = '';
        status.textContent = '';
      }
      return result.current;
    }, () => message);
  });
  remove.addEventListener('click', () => {
    if (section.hidden || !saved || remove.disabled) return;
    closeTimedReview();
    reviewedRemoval = saved;
    controls();
    cancelRemoval.focus();
  });
  cancelRemoval.addEventListener('click', () => {
    if (section.hidden || busy || !reviewedRemoval) return;
    reviewedRemoval = null;
    controls();
    storageStatus.textContent = 'Removal canceled. Saved calendar unchanged.';
    remove.focus();
  });
  confirmRemoval.addEventListener('click', () => {
    const expected = reviewedRemoval;
    if (section.hidden || busy || !expected) return;
    reviewedRemoval = null;
    let didRemove = false;
    void store(async db => {
      const outcome = await db.remove(expected);
      didRemove = outcome.kind === 'removed';
      return outcome.kind === 'changed' ? outcome.current : null;
    }, () => didRemove ? 'Saved calendar removed.' :
      'The saved calendar changed in another tab. This tab did not remove anything.');
  });

  const show = (visible: boolean) => {
    section.hidden = !visible;
    closeTimedReview();
    agenda?.show(visible);
    access++;
    change++;
    clearAvoidance();
    busy = ready = false;
    staleSource = false;
    resetPreview();
    saved = null;
    savedRows = [];
    resetFind();
    reviewedRemoval = null;
    input.value = '';
    status.textContent = '';
    storageStatus.textContent = '';
    savedMeta.replaceChildren();
    savedItems.replaceChildren();
    controls();
    if (visible) void store(db => db.read(), '');
  };
  return { show, currentCanvasWeekExclusions };
}
