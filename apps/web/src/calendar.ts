import type { CalendarPreview, CalendarTime } from '../../../packages/shared/src/calendar.ts';
import { MAX_CALENDAR_BYTES, MAX_CALENDAR_ITEMS, previewCalendar } from '../../../packages/shared/src/calendar.ts';
import { calendarStorage } from './calendar-import-store.ts';
import type { ImportedItem, SavedCalendar } from './calendar-import-store.ts';
import type { PrepareCalendarDeadline } from './planner.ts';

function label(time: CalendarTime): string {
  switch (time.kind) {
    case 'date': return `${time.value} (all day)`;
    case 'floating': return `${time.value.replace('T', ' ')} (local time, no zone specified)`;
    case 'instant':
      return `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short',
        timeZone: time.timeZone }).format(new Date(time.value))} (${time.timeZone})`;
  }
}

function render(items: ImportedItem[], use?: (title: string, date: string) => void): DocumentFragment {
  const rows = document.createDocumentFragment();
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = `${item.title} · ${item.kind === 'deadline' ? 'Due ' : ''}${label(item.when)}`;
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
    if (use && item.kind === 'deadline' && item.when.kind === 'date' && item.title.trim() && item.title.length <= 160) {
      const date = item.when.value;
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = 'Use in manual planner';
      action.setAttribute('aria-label', 'Use in manual planner: ' + item.title);
      action.addEventListener('click', () => use(item.title, date));
      li.append(' · ', action);
    }
    rows.append(li);
  }
  return rows;
}

const counts = ({ items, skipped }: Pick<SavedCalendar, 'items' | 'skipped'>) =>
  `${items.length} item(s) · ${skipped} skipped (unsupported, inactive, or incomplete)`;

export function wireCalendarPreview(prepare: PrepareCalendarDeadline) {
  const section = document.getElementById('calendar-preview');
  const input = document.querySelector<HTMLInputElement>('#calendar-file');
  const status = document.getElementById('calendar-status');
  const list = document.getElementById('calendar-items');
  const save = document.querySelector<HTMLButtonElement>('#calendar-save');
  const clear = document.querySelector<HTMLButtonElement>('#calendar-clear-preview');
  const remove = document.querySelector<HTMLButtonElement>('#calendar-remove');
  const review = document.getElementById('calendar-remove-review');
  const confirmRemoval = document.querySelector<HTMLButtonElement>('#calendar-remove-confirm');
  const cancelRemoval = document.querySelector<HTMLButtonElement>('#calendar-remove-cancel');
  const savedMeta = document.getElementById('calendar-saved-meta');
  const savedItems = document.getElementById('calendar-saved-items');
  const storageStatus = document.getElementById('calendar-storage-status');
  if (!section || !input || !status || !list || !save || !clear || !remove || !review || !confirmRemoval ||
    !cancelRemoval || !savedMeta || !savedItems || !storageStatus) {
    return (_visible: boolean) => {};
  }

  const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let change = 0;
  let access = 0;
  let busy = false;
  let ready = false;
  let preview: CalendarPreview | undefined;
  let saved: SavedCalendar | null = null;
  let reviewedRemoval: SavedCalendar | null = null;
  const controls = () => {
    save.textContent = saved ? 'Replace saved calendar' : 'Save calendar on this browser';
    save.disabled = !ready || busy || !preview?.items.length;
    clear.hidden = !input.files?.length;
    clear.disabled = busy;
    remove.hidden = saved === null;
    remove.disabled = busy;
    review.hidden = reviewedRemoval === null;
    confirmRemoval.disabled = busy;
    cancelRemoval.disabled = busy;
    input.disabled = busy;
  };
  const useSavedDeadline = async (source: SavedCalendar, title: string, date: string) => {
    if (section.hidden || busy || reviewedRemoval || saved !== source || source.items.length > MAX_CALENDAR_ITEMS) return;
    const session = access;
    busy = true;
    controls();
    storageStatus.textContent = 'Checking the saved calendar on this browser…';
    try {
      // Verify only on an explicit Use action. Another tab may have replaced
      // or deleted the single saved snapshot since these rows were rendered.
      const current = await calendarStorage(window.indexedDB).read();
      if (session !== access || section.hidden || saved !== source) return;
      if (!current || current.items.length > MAX_CALENDAR_ITEMS || JSON.stringify(current) !== JSON.stringify(source)) {
        storageStatus.textContent = 'The saved calendar changed. Reload to review it before copying a deadline.';
        return;
      }
      const outcome = prepare(title, date);
      storageStatus.textContent = outcome === 'prepared' ? 'Title and date copied. No draft has been saved.' :
        outcome === 'dirty' ? 'Your manual planner already has unfinished input. Nothing was changed.' :
          'The manual planner is not ready to accept this deadline. Nothing was changed.';
    } catch {
      if (session === access) storageStatus.textContent = 'Could not check the saved calendar. Nothing was copied.';
    } finally {
      if (session === access) { busy = false; controls(); }
    }
  };
  const showSaved = (value: SavedCalendar | null) => {
    const rows = value ? render(value.items, (title, date) => { void useSavedDeadline(value, title, date); }) : null;
    saved = value;
    reviewedRemoval = null;
    savedMeta.replaceChildren();
    savedItems.replaceChildren();
    if (!value || !rows) { savedMeta.textContent = 'No calendar saved in this browser.'; return; }
    const time = document.createElement('time');
    time.dateTime = new Date(value.importedAt).toISOString();
    time.textContent = timestamp.format(value.importedAt);
    savedMeta.append('Imported ', time, ` · ${counts(value)}`);
    savedItems.append(rows);
  };

  input.addEventListener('change', async () => {
    const attempt = ++change;
    const file = input.files?.[0];
    list.replaceChildren();
    status.textContent = '';
    preview = undefined;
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
      list.replaceChildren(render(result.items));
      status.textContent = counts(result);
      preview = result;
      controls();
    } catch (error) {
      if (attempt === change) status.textContent = error instanceof Error ? error.message : 'Unable to read this file.';
    }
  });

  clear.addEventListener('click', () => {
    if (section.hidden || busy || !input.files?.length) return;
    change++;
    preview = undefined;
    input.value = '';
    list.replaceChildren();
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
      if (session === access) storageStatus.textContent = 'Calendar storage is unavailable. You can still preview files.';
    } finally {
      if (session === access) { busy = false; controls(); }
    }
  }

  save.addEventListener('click', () => {
    const selected = preview;
    if (!selected || save.disabled) return;
    void store(async db => {
      const session = access;
      const result = await db.save(selected);
      if (session === access) {
        preview = undefined;
        input.value = '';
        status.textContent = '';
        list.replaceChildren();
      }
      return result;
    }, 'Calendar saved on this browser.');
  });
  remove.addEventListener('click', () => {
    if (section.hidden || !saved || remove.disabled) return;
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

  return (visible: boolean) => {
    section.hidden = !visible;
    access++;
    change++;
    busy = ready = false;
    preview = undefined;
    saved = null;
    reviewedRemoval = null;
    input.value = '';
    status.textContent = '';
    storageStatus.textContent = '';
    savedMeta.replaceChildren();
    savedItems.replaceChildren();
    list.replaceChildren();
    controls();
    if (visible) void store(db => db.read(), '');
  };
}
