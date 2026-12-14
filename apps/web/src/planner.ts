import {
  DeadlineReviewConflict, inspectManualPlannerCopy, isLocalDay, localDay, MAX_DEADLINES_FROM_COPY, MAX_DRAFTS, MAX_MANUAL_PLANNER_COPY_BYTES, MAX_STUDY_BLOCKS, MAX_STUDY_BLOCKS_FROM_COPY,
  openDraftStore, openManualPlannerRestoreReview, orderedStudyBlocks, overlappingStudyBlocks, tasksForView, validateSubjectRename, weeklyStudyBlockCopyDates,
} from './planner-store.ts';
import type { ManualRestoreDestination } from './planner-store.ts';
import type { DraftChange, DraftDetails, DraftTask, ReviewedSubjectRename, StudyBlock, StudyBlockChange, StudyBlockDetails, StudyHours } from './planner-store.ts';
import type { SavedFileDeadlineScope } from './calendar.ts';
import type { CanvasToday } from '../../../packages/shared/src/contracts.ts';
import { MAX_FOCUS_MINUTES } from './focus-timer.ts';
import { buildManualDeadlineIcs, isCalendarMarker, MAX_DEADLINES_PER_ICS, prepareStudyBlockCalendar,
  prepareStudyWeekCalendar, studyBlockCalendarTimes } from './manual-deadline-ics.ts';
import { nextStudyAction, remainingBlockFocusMinutes } from './next-study-action.ts';
import type { NextBlockTiming } from './next-study-action.ts';
import { wireDeadlinePaste } from './deadline-paste.ts';
import { MAX_WEEK_CALENDAR_EXCLUSIONS, wireDeadlinePrepPlan, wireManualStudyWeek, previewCanvasDateStudySlot, previewCanvasTimedStudySlot, previewCanvasStudyWeek, wireStudySlot } from './study-slot.ts';
import type { CanvasStudyPreview, CanvasWeekPreview, ReviewedCalendarExclusion, TemporaryCalendarConflict } from './study-slot.ts';
import { summarizeManualSubjects, wireSubjectShelf, wireSubjectsSummary } from './subjects-summary.ts';
import { manualAgendaForWeek, wireWeeklyAgenda } from './weekly-agenda.ts';
import type { AgendaHours } from './weekly-agenda.ts';

type PlannerStore = Awaited<ReturnType<typeof openDraftStore>>;
type DraftAction = DraftChange | { kind: 'remove'; id: string; reviewed: DraftTask; mayWrite: () => boolean };
const MAX_PLANNER_SEARCH = 160;
const searchText = (value: string) => value.normalize('NFC').toLowerCase().normalize('NFC');
function plannerSearchQuery(value: string): string | null {
  if (value.length > MAX_PLANNER_SEARCH || /\p{Cc}/u.test(value)) return null;
  return searchText(value.trim());
}
const matchesDeadline = (task: DraftTask, query: string) =>
  searchText(task.title).includes(query) || searchText(task.subject).includes(query);
export type PrepareCalendarDeadline = (title: string, date: string) => 'prepared' | 'dirty' | 'unavailable';
export type PrepareCanvasStudyBlock = (slot: Pick<StudyBlock, 'day' | 'start' | 'end'>, title: string) =>
  'prepared' | 'dirty' | 'unavailable';

function wireStudyHours(panel: HTMLElement, receive: (hours: StudyHours | null) => void, onReadError: () => void) {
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
  let saving = false;

  const setSaved = (value: StudyHours | null) => {
    saved = value;
    clear.disabled = value === null;
  };
  const draw = (value: StudyHours | null) => {
    setSaved(value);
    start.value = value?.start ?? '';
    end.value = value?.end ?? '';
  };

  const dirty = () => start.value !== (saved?.start ?? '') || end.value !== (saved?.end ?? '') ||
    start.validity.badInput || end.validity.badInput;
  const apply = async (value: StudyHours | null) => {
    if (!db || fieldset.disabled || panel.hidden || document.visibilityState !== 'visible') return;
    const attempt = session;
    const mayWrite = () => attempt === session && db !== null && !panel.hidden && document.visibilityState === 'visible';
    fieldset.disabled = true;
    saving = true;
    status.textContent = '';
    try {
      const result = await db.writeStudyHours(value, saved, mayWrite);
      if (!mayWrite() || result.kind === 'stale') return;
      if (result.kind === 'changed') {
        setSaved(result.current);
        receive(result.current);
        const current = result.current ? `${result.current.start}–${result.current.end}` : 'no saved window';
        status.textContent = `Saved study hours changed in another tab: ${current}. Nothing was changed here. ` +
          'Your typed times are unchanged. Review the current window before choosing Save or Clear again.';
        return;
      }
      draw(value);
      receive(value);
      status.textContent = value === null
        ? 'Preferred study hours cleared from this browser.'
        : 'Preferred study hours saved in this browser.';
    } catch (error) {
      if (attempt === session) status.textContent = error instanceof Error ? error.message : 'Could not save preferred study hours.';
    } finally {
      if (attempt === session) {
        saving = false;
        fieldset.disabled = false;
      }
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void apply({ start: start.value, end: end.value });
  });
  clear.addEventListener('click', () => { if (saved !== null) void apply(null); });

  return {
    saving: () => saving,
    restoreReady: () => db !== null && !fieldset.disabled && !saving,
    dirty,
    prepare(value: StudyHours): 'prepared' | 'dirty' | 'unchanged' | 'unavailable' {
      if (!db || saving || fieldset.disabled || panel.hidden || form.closest('[hidden], [inert]') ||
          document.visibilityState !== 'visible') return 'unavailable';
      if (dirty()) return 'dirty';
      if (saved && saved.start === value.start && saved.end === value.end) return 'unchanged';
      start.value = value.start;
      end.value = value.end;
      status.textContent = 'Times copied from the file. Use Save study hours to keep them.';
      start.focus();
      return 'prepared';
    },
    lockRestore(locked: boolean) { fieldset.disabled = locked || !db || saving; },
    acceptRestore(value: StudyHours | null) { draw(value); receive(value); },
    reset() {
      session++;
      db = null;
      saving = false;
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
        receive(value);
        db = store;
        fieldset.disabled = false;
      } catch {
        if (attempt === session) {
          status.textContent = 'Browser storage is unavailable. Preferred study hours cannot be saved.';
          onReadError();
        }
      }
    },
  };
}

type StudyBlockActivityKind = StudyBlockChange['kind'] | 'copy' | 'copy-weekly';

function wireStudyBlocks(panel: HTMLElement, receive: (blocks: StudyBlock[]) => void, onReadError: () => void,
  prepareFocusDuration: (minutes: number) => boolean, beginActivity: (kind: StudyBlockActivityKind) => () => void) {
  const section = panel.querySelector<HTMLElement>('#study-blocks');
  const form = section?.querySelector<HTMLFormElement>('#study-block-form');
  const fieldset = form?.querySelector('fieldset');
  const title = form?.querySelector<HTMLInputElement>('[name=title]');
  const day = form?.querySelector<HTMLInputElement>('[name=day]');
  const start = form?.querySelector<HTMLInputElement>('[name=start]');
  const end = form?.querySelector<HTMLInputElement>('[name=end]');
  const editForm = section?.querySelector<HTMLFormElement>('#study-block-edit-form');
  const editFields = editForm?.querySelector('fieldset');
  const editTitle = editForm?.querySelector<HTMLInputElement>('[name=title]');
  const editDay = editForm?.querySelector<HTMLInputElement>('[name=day]');
  const editStart = editForm?.querySelector<HTMLInputElement>('[name=start]');
  const editEnd = editForm?.querySelector<HTMLInputElement>('[name=end]');
  const cancelEdit = editForm?.querySelector<HTMLButtonElement>('#study-block-edit-cancel');
  const copyForm = section?.querySelector<HTMLFormElement>('#study-block-copy-form');
  const copyFields = copyForm?.querySelector('fieldset');
  const copyDetails = copyForm?.querySelector<HTMLElement>('#study-block-copy-source');
  const copyDate = copyForm?.querySelector<HTMLInputElement>('#study-block-copy-date');
  const copyCount = copyForm?.querySelector<HTMLSelectElement>('#study-block-copy-count');
  const copySingle = copyForm?.querySelector<HTMLButtonElement>('#study-block-copy-single');
  const previewCopies = copyForm?.querySelector<HTMLButtonElement>('#study-block-copy-preview-weekly');
  const weeklyCopy = copyForm?.querySelector<HTMLElement>('#study-block-copy-weekly');
  const weeklyDates = weeklyCopy?.querySelector<HTMLElement>('#study-block-copy-weekly-dates');
  const confirmWeeklyCopy = weeklyCopy?.querySelector<HTMLButtonElement>('#study-block-copy-weekly-confirm');
  const cancelCopy = copyForm?.querySelector<HTMLButtonElement>('#study-block-copy-cancel');
  const status = section?.querySelector<HTMLElement>('#study-block-status');
  const content = section?.querySelector<HTMLElement>('#study-block-list');
  const filter = section?.querySelector<HTMLSelectElement>('#study-block-filter');
  const filterStatus = section?.querySelector<HTMLElement>('#study-block-filter-status');
  const search = section?.querySelector<HTMLInputElement>('#study-block-title-search');
  const clearSearch = section?.querySelector<HTMLButtonElement>('#study-block-title-search-clear');
  if (!form || !fieldset || !title || !day || !start || !end || !editForm || !editFields || !editTitle ||
    !editDay || !editStart || !editEnd || !cancelEdit || !copyForm || !copyFields || !copyDetails ||
    !copyDate || !copyCount || !copySingle || !previewCopies || !weeklyCopy || !weeklyDates ||
    !confirmWeeklyCopy || !cancelCopy || !status || !content || !filter || !filterStatus || !search || !clearSearch) return null;

  const exportReview = document.createElement('section');
  exportReview.id = 'study-block-calendar-review';
  exportReview.setAttribute('aria-label', 'Review the study block calendar file');
  const exportDetails = document.createElement('p');
  const exportHelp = document.createElement('p');
  exportHelp.textContent = 'This file contains the title and times for one event. ' +
    'It doesn’t sync with your calendar. Importing it again can create a duplicate.';
  const exportDownload = document.createElement('a');
  exportDownload.id = 'study-block-calendar-download';
  exportDownload.textContent = 'Download study block calendar file';
  exportDownload.download = 'symind-study-block.ics';
  exportDownload.className = 'desk-quiet-link';
  const exportCancel = document.createElement('button');
  exportCancel.type = 'button';
  exportCancel.textContent = 'Discard study block calendar file';
  const exportActions = document.createElement('div');
  exportActions.className = 'draft-controls';
  exportActions.append(exportDownload, exportCancel);
  exportReview.append(exportDetails, exportHelp, exportActions);
  exportReview.hidden = true;
  content.before(exportReview);
  let exporting: { block: StudyBlock; control: HTMLButtonElement; url: string;
    times: NonNullable<ReturnType<typeof studyBlockCalendarTimes>> } | null = null;
  const clearExport = () => {
    if (exporting) URL.revokeObjectURL(exporting.url);
    exporting = null;
    exportDownload.removeAttribute('href');
    exportDetails.textContent = '';
    exportReview.hidden = true;
  };

  const undoControl = document.createElement('button');
  undoControl.type = 'button';
  undoControl.textContent = 'Undo last study block removal';
  const undoNote = document.createElement('small');
  undoNote.id = 'study-block-undo-note';
  undoNote.textContent = 'Only in this tab. Switching away or another study block action clears it.';
  undoControl.setAttribute('aria-describedby', 'study-block-status study-block-undo-note');
  const undoAction = document.createElement('div');
  undoAction.append(undoControl, ' ', undoNote);
  undoAction.hidden = undoControl.disabled = true;
  status.after(undoAction);
  let removed: StudyBlock | null = null;
  let undoGeneration = 0;
  const clearUndo = () => {
    undoGeneration++;
    removed = null;
    undoAction.hidden = undoControl.disabled = true;
  };

  let db: PlannerStore | null = null;
  let busy = false;
  let session = 0;
  let initialDay = '';
  let restoring = false;
  let editing: StudyBlock | null = null;
  let copySource: StudyBlock | null = null;
  let loaded: StudyBlock[] = [];
  const displayedTitles = new Map<StudyBlock, HTMLSpanElement>();
  let scope: 'all' | 'upcoming' | 'past' = 'all';
  let shownDay = '';
  let searchTextInput = '';
  let titleQuery = '';
  const syncFilter = () => {
    const disabled = !db || busy || restoring || editing !== null || copySource !== null;
    filter.disabled = disabled;
    search.disabled = disabled;
    clearSearch.disabled = disabled || !searchTextInput;
  };
  const rowCurrent = (control: HTMLButtonElement) => db !== null && !restoring && !panel.hidden &&
    document.visibilityState === 'visible' && content.contains(control) && !control.closest('[hidden], [inert]');
  const canExport = (block: StudyBlock, control: HTMLButtonElement) => !busy && !editing && !copySource &&
    rowCurrent(control) && loaded.includes(block) && (scope === 'all' || shownDay === localDay(new Date()));
  exportDownload.addEventListener('click', event => {
    const current = exporting;
    if (!event.isTrusted || !current || exportReview.hidden || exportDownload.href !== current.url ||
        !canExport(current.block, current.control)) {
      event.preventDefault();
      if (event.isTrusted) clearExport();
      return;
    }
    const { times } = current;
    const currentTimes = studyBlockCalendarTimes(current.block);
    if (currentTimes?.start !== times.start || currentTimes.end !== times.end || currentTimes.timeZone !== times.timeZone) {
      event.preventDefault();
      clearExport();
      status.textContent = 'The local time zone changed. Prepare the calendar file again.';
      if (rowCurrent(current.control)) current.control.focus();
    }
  });
  exportCancel.addEventListener('click', event => {
    const current = exporting;
    if (!event.isTrusted || !current || exportReview.hidden || panel.hidden || document.visibilityState !== 'visible') return;
    clearExport();
    if (rowCurrent(current.control)) current.control.focus();
  });
  type WeeklyCopyReview = { source: StudyBlock; days: string[]; count: string };
  let weeklyReview: WeeklyCopyReview | null = null;
  const clearWeeklyCopy = () => {
    weeklyReview = null;
    weeklyCopy.hidden = true;
    cancelCopy.removeAttribute('aria-keyshortcuts');
    weeklyDates.replaceChildren();
    confirmWeeklyCopy.disabled = true;
  };
  const updateCopyMode = () => {
    copySingle.hidden = copyCount.value !== '1';
    copySingle.disabled = copySingle.hidden;
    previewCopies.hidden = !copySingle.hidden;
    previewCopies.disabled = previewCopies.hidden;
  };
  const describe = (block: StudyBlock) => `${block.title} · ${block.day} · ${block.start}–${block.end}`;
  const closeCopy = () => {
    copySource = null;
    copyForm.hidden = true;
    copyFields.disabled = true;
    copyForm.reset();
    clearWeeklyCopy();
    updateCopyMode();
    copyDetails.textContent = '';
    content.inert = false;
    fieldset.disabled = !db || busy || restoring;
    syncFilter();
  };
  const closeEdit = () => {
    editing = null;
    editForm.hidden = true;
    editFields.disabled = true;
    editForm.reset();
    syncFilter();
  };
  const focusEditButton = (id: string) => {
    const match = [...content.querySelectorAll<HTMLButtonElement>('button[data-edit-block]')]
      .find(button => button.dataset.editBlock === id);
    (match ?? (scope === 'all' || filter.disabled ? title : filter)).focus();
  };
  const focusCopyButton = (id: string) => {
    const match = [...content.querySelectorAll<HTMLButtonElement>('button[data-copy-block]')]
      .find(button => button.dataset.copyBlock === id);
    (match ?? (scope === 'all' || filter.disabled ? title : filter)).focus();
  };
  const openCopy = (block: StudyBlock) => {
    if (panel.hidden || document.visibilityState !== 'visible' || busy || restoring || !db || copySource) return;
    if (editing) {
      status.textContent = 'Save or cancel the open study block edit before copying.';
      editTitle.focus();
      return;
    }
    clearUndo();
    clearExport();
    copySource = { ...block };
    copyDetails.textContent = describe(block);
    copyForm.hidden = false;
    copyFields.disabled = false;
    fieldset.disabled = true;
    content.inert = true;
    syncFilter();
    status.textContent = '';
    copyDate.focus();
  };
  const openEdit = (block: StudyBlock) => {
    if (panel.hidden || busy || restoring || !db || copySource) return;
    if (editing) {
      if (editing.id !== block.id) status.textContent = 'Save or cancel the open study block edit first.';
      editTitle.focus();
      return;
    }
    clearUndo();
    clearExport();
    editing = block;
    editTitle.value = block.title;
    editDay.value = block.day;
    editStart.value = block.start;
    editEnd.value = block.end;
    editForm.hidden = false;
    editFields.disabled = false;
    syncFilter();
    status.textContent = '';
    editTitle.focus();
  };
  const minuteOfDay = (time: string) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
    ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
    : Number.NaN;
  const draw = (blocks: StudyBlock[]) => {
    clearExport();
    loaded = blocks;
    displayedTitles.clear();
    const ordered = orderedStudyBlocks(blocks);
    shownDay = localDay(new Date());
    const inRange = scope === 'all' ? ordered : ordered.filter(block =>
      scope === 'past' ? block.day < shownDay : block.day >= shownDay);
    const visible = titleQuery ? inRange.filter(block => searchText(block.title).includes(titleQuery)) : inRange;
    filterStatus.textContent = titleQuery
      ? `Showing ${visible.length} of ${inRange.length} saved study blocks in this date range by title.`
      : scope === 'all' ? '' : `Showing ${visible.length} of ${ordered.length} saved study blocks. Local date: ${shownDay}.`;
    if (!visible.length) {
      const empty = document.createElement('p');
      empty.textContent = !ordered.length ? 'No study blocks saved in this browser.' :
        titleQuery ? 'No saved study blocks match this title in the selected date range.' :
          'No saved study blocks match this date range.';
      content.replaceChildren(empty);
      return;
    }
    const list = document.createElement('ul');
    for (const block of visible) {
      const row = document.createElement('li');
      const detail = document.createElement('span');
      detail.textContent = describe(block);
      detail.tabIndex = -1;
      displayedTitles.set(block, detail);
      row.append(detail);
      const overlaps = overlappingStudyBlocks(block, ordered);
      const [firstOverlap] = overlaps;
      if (firstOverlap) {
        const warning = document.createElement('strong');
        warning.className = 'study-block-warning';
        warning.textContent = overlaps.length === 1
          ? `Overlaps ${firstOverlap.title}`
          : `Overlaps ${overlaps.length} study blocks`;
        row.append(' · ', warning);
      }
      const controls = document.createElement('div');
      controls.className = 'draft-controls';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove study block: ${detail.textContent}`);
      remove.addEventListener('click', () => {
        const attempt = session;
        const mayWrite = () => attempt === session && !editing && !copySource && rowCurrent(remove);
        if (busy || !mayWrite()) return;
        const reviewed = { ...block };
        if (window.confirm(`Remove this saved study block from this browser?\n\n${describe(reviewed)} local time`) && mayWrite()) {
          void apply({ kind: 'remove', reviewed, mayWrite }, remove);
        }
      });
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Edit';
      edit.setAttribute('aria-label', `Edit study block: ${detail.textContent}`);
      edit.dataset.editBlock = block.id;
      edit.addEventListener('click', () => { if (rowCurrent(edit)) openEdit(block); });
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = 'Copy to another date';
      copy.setAttribute('aria-label', `Copy to another date: ${detail.textContent}`);
      copy.dataset.copyBlock = block.id;
      copy.addEventListener('click', () => { if (rowCurrent(copy)) openCopy(block); });
      controls.append(edit, copy, remove);
      // Use only this displayed block's full local clock length, not elapsed or remaining time.
      const duration = minuteOfDay(block.end) - minuteOfDay(block.start);
      if (Number.isInteger(duration) && duration >= 1 && duration <= MAX_FOCUS_MINUTES) {
        const focus = document.createElement('button');
        focus.type = 'button';
        focus.textContent = `Use ${duration} ${duration === 1 ? 'minute' : 'minutes'} in Focus timer`;
        focus.setAttribute('aria-label', `${focus.textContent}: ${detail.textContent}`);
        focus.addEventListener('click', () => {
          if (busy || editing || copySource || !rowCurrent(focus)) return;
          status.textContent = prepareFocusDuration(duration)
            ? 'Block length prepared in Focus timer. Choose Start there when ready.'
            : 'Focus timer is not ready. Finish or reset the existing session first.';
        });
        controls.append(focus);
      }
      const calendar = document.createElement('button');
      calendar.type = 'button';
      calendar.textContent = 'Prepare calendar file';
      calendar.setAttribute('aria-label', `Prepare calendar file: ${detail.textContent}`);
      calendar.addEventListener('click', event => {
        if (!event.isTrusted || !canExport(block, calendar)) return;
        clearExport();
        try {
          const prepared = prepareStudyBlockCalendar(block, new Date());
          if (!prepared) {
            status.textContent = 'This time cannot be exported unambiguously in the browser’s current time zone.';
            return;
          }
          const { times, file } = prepared;
          const url = URL.createObjectURL(new Blob([file], { type: 'text/calendar;charset=utf-8' }));
          exporting = { block, control: calendar, url, times };
          exportDetails.textContent = `${describe(block)} · ${times.timeZone}`;
          exportDownload.href = url;
          exportReview.hidden = false;
          status.textContent = '';
          exportCancel.focus();
        } catch {
          clearExport();
          status.textContent = 'Could not prepare the calendar file. Nothing was downloaded.';
        }
      });
      controls.append(calendar);
      row.append(controls);
      list.append(row);
    }
    content.replaceChildren(list);
  };

  const refreshDateView = () => {
    if (scope === 'all' || filter.disabled || panel.hidden || document.visibilityState !== 'visible' ||
      shownDay === localDay(new Date())) return;
    const restoreFocus = content.contains(document.activeElement);
    draw(loaded);
    if (restoreFocus) filter.focus();
  };
  filter.addEventListener('change', () => {
    const selected = filter.value;
    if (filter.disabled || panel.hidden || document.visibilityState !== 'visible' ||
      (selected !== 'all' && selected !== 'upcoming' && selected !== 'past')) {
      filter.value = scope;
      return;
    }
    scope = selected;
    draw(loaded);
  });
  const changeTitleSearch = (raw: string) => {
    if (search.disabled || panel.hidden || document.visibilityState !== 'visible') {
      search.value = searchTextInput;
      return false;
    }
    const next = plannerSearchQuery(raw);
    if (next === null) {
      search.value = searchTextInput;
      filterStatus.textContent = 'Use up to 160 characters of plain text to find study blocks.';
      return false;
    }
    searchTextInput = raw;
    titleQuery = next;
    search.value = raw;
    syncFilter();
    draw(loaded);
    return true;
  };
  search.addEventListener('input', () => { changeTitleSearch(search.value); });
  clearSearch.addEventListener('click', () => {
    if (!clearSearch.disabled && changeTitleSearch('')) search.focus();
  });

  const apply = async (change: StudyBlockChange, removeControl?: HTMLButtonElement) => {
    const mayWrite = change.kind === 'remove' || change.kind === 'undo-remove' ? change.mayWrite : () => true;
    if (!db || busy || restoring || panel.hidden || copySource || !mayWrite()) return;
    clearExport();
    const wasUndoFocused = change.kind === 'undo-remove' && document.activeElement === undoControl;
    const undoFocusUnchanged = () => wasUndoFocused &&
      (document.activeElement === undoControl || document.activeElement === document.body);
    if (change.kind === 'undo-remove') undoControl.disabled = true;
    else clearUndo();
    const attempt = session;
    const recovery = undoGeneration;
    const acknowledge = beginActivity(change.kind);
    busy = true;
    syncFilter();
    fieldset.disabled = true;
    editFields.disabled = true;
    status.textContent = '';
    let focusUpdated: string | undefined;
    let focusAdd = false;
    try {
      const blocks = await db.updateStudyBlocks(change);
      if (attempt !== session || !mayWrite()) return;
      const offerUndoFocus = removeControl && document.activeElement === removeControl;
      const restoreFocus = undoFocusUnchanged();
      draw(blocks);
      receive(blocks);
      acknowledge();
      if (change.kind === 'add') {
        const overlaps = overlappingStudyBlocks(change.block, blocks);
        form.reset();
        initialDay = change.block.day;
        day.value = initialDay;
        status.textContent = overlaps.length
          ? 'Study block saved with an overlap.'
          : 'Study block saved in this browser.';
      } else if (change.kind === 'edit') {
        const updated = blocks.find(block => block.id === change.id);
        closeEdit();
        status.textContent = updated && overlappingStudyBlocks(updated, blocks).length
          ? 'Study block updated with an overlap.'
          : 'Study block updated in this browser.';
        focusUpdated = change.id;
      } else if (change.kind === 'undo-remove') {
        clearUndo();
        status.textContent = overlappingStudyBlocks(change.reviewed, blocks).length
          ? 'Study block restored with an overlap.'
          : 'Study block restored in this browser.';
        if (restoreFocus) focusUpdated = change.reviewed.id;
      } else {
        status.textContent = 'Study block removed from this browser.';
        if (recovery === undoGeneration && document.visibilityState === 'visible') {
          removed = { ...change.reviewed };
          undoAction.hidden = undoControl.disabled = false;
          if (offerUndoFocus) undoControl.focus();
        }
      }
    } catch (error) {
      if (change.kind === 'undo-remove' && recovery !== undoGeneration) return;
      if (attempt === session) {
        if (change.kind === 'undo-remove') {
          focusAdd = undoFocusUnchanged();
          clearUndo();
        }
        status.textContent = error instanceof Error ? error.message : 'Could not save the study block.';
      }
    } finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = false;
        editFields.disabled = editForm.hidden;
        syncFilter();
        if (focusUpdated !== undefined) focusEditButton(focusUpdated);
        else if (focusAdd) title.focus();
      }
    }
  };

  undoControl.addEventListener('click', event => {
    const reviewed = removed;
    const attempt = session;
    const recovery = undoGeneration;
    const mayWrite = () => reviewed !== null && removed === reviewed && attempt === session &&
      recovery === undoGeneration && db !== null && !editing && !copySource && !restoring &&
      !panel.hidden && document.visibilityState === 'visible' && undoControl.isConnected &&
      !undoControl.closest('[hidden], [inert]');
    if (!event.isTrusted || !reviewed || undoControl.disabled || !mayWrite()) return;
    void apply({ kind: 'undo-remove', reviewed, mayWrite });
  });

  const copyAvailable = () => !busy && !restoring && !panel.hidden && !copyForm.hidden &&
    document.visibilityState === 'visible';
  const commitCopies = async (source: StudyBlock, target: string, review: WeeklyCopyReview | null) => {
    if (!db || !copyAvailable()) return;
    const attempt = session;
    const targets = (review?.days ?? [target]).map(day => ({ day, id: crypto.randomUUID() }));
    const [first] = targets;
    if (!first) return;
    const acknowledge = beginActivity(review ? 'copy-weekly' : 'copy');
    busy = true;
    syncFilter();
    copyFields.disabled = true;
    status.textContent = 'Copying the reviewed study block in this browser…';
    let focusCopied: string | undefined;
    try {
      const mayWrite = () => attempt === session && copySource === source && !panel.hidden && !copyForm.hidden &&
        document.visibilityState === 'visible' && copyDate.value === target &&
        (review ? weeklyReview === review && !weeklyCopy.hidden && copyCount.value === review.count : copyCount.value === '1');
      const blocks = review ? await db.copyWeeklyStudyBlock({ source, targets }, mayWrite) :
        await db.copyStudyBlock({ source, ...first }, mayWrite);
      if (attempt !== session) return;
      const copied = blocks.find(block => block.id === first.id);
      const moveFocus = copySource === source && document.visibilityState === 'visible';
      closeCopy();
      draw(blocks);
      receive(blocks);
      if (targets.every(({ id }) => blocks.some(block => block.id === id))) acknowledge();
      if (review) status.textContent = `Added ${targets.length} weekly copies in this browser. The original is unchanged.`;
      else status.textContent = copied && overlappingStudyBlocks(copied, blocks).length
        ? 'Study block copied with an overlap. The original is unchanged.'
        : 'Study block copied in this browser. The original is unchanged.';
      if (moveFocus) focusCopied = first.id;
    } catch (error) {
      if (attempt === session) {
        if (review) clearWeeklyCopy();
        status.textContent = error instanceof Error ? error.message : 'Could not copy the study block.';
      }
    } finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = copySource !== null;
        copyFields.disabled = copySource === null;
        syncFilter();
        if (focusCopied !== undefined) focusCopyButton(focusCopied);
        else if (copySource && document.visibilityState === 'visible') copyDate.focus();
      }
    }
  };
  const copyInputChanged = () => {
    if (!copySource || !copyAvailable()) return;
    if (weeklyReview) status.textContent = 'Copy choices changed. Preview the weekly dates again. Nothing was copied.';
    clearWeeklyCopy();
    updateCopyMode();
  };
  copyForm.addEventListener('input', copyInputChanged);
  copyForm.addEventListener('change', copyInputChanged);
  copyForm.addEventListener('submit', event => {
    event.preventDefault();
    const source = copySource;
    if (!source || !db || !copyAvailable()) return;
    const first = copyDate.value;
    if (copyCount.value === '1') {
      if (!isLocalDay(first) || first === source.day) {
        status.textContent = 'Choose a different valid date. Nothing was copied.';
        copyDate.focus();
        return;
      }
      void commitCopies(source, first, null);
      return;
    }
    const days = weeklyStudyBlockCopyDates(source.day, first, Number(copyCount.value));
    if (!days) {
      clearWeeklyCopy();
      status.textContent = 'Choose valid weekly dates that do not include the original block. Nothing was copied.';
      copyDate.focus();
      return;
    }
    weeklyReview = { source, days, count: copyCount.value };
    weeklyDates.replaceChildren(...days.map(day => {
      const li = document.createElement('li');
      li.textContent = `${day} · ${source.start}–${source.end} local time`;
      return li;
    }));
    weeklyCopy.hidden = false;
    cancelCopy.setAttribute('aria-keyshortcuts', 'Escape');
    confirmWeeklyCopy.disabled = false;
    status.textContent = 'Review the exact weekly dates. Nothing was copied.';
    cancelCopy.focus();
  });
  confirmWeeklyCopy.addEventListener('click', () => {
    const review = weeklyReview;
    if (!review || weeklyCopy.hidden || confirmWeeklyCopy.disabled || !copyAvailable()) return;
    const [first] = review.days;
    if (first === undefined || copySource !== review.source || copyDate.value !== first || copyCount.value !== review.count) {
      clearWeeklyCopy();
      status.textContent = 'Copy choices changed. Preview the weekly dates again. Nothing was copied.';
      copyDate.focus();
      return;
    }
    void commitCopies(review.source, first, review);
  });
  const cancelCurrentCopy = () => {
    if (panel.hidden || busy || !copySource) return;
    const { id } = copySource;
    closeCopy();
    status.textContent = 'Copy canceled. Nothing was copied.';
    focusCopyButton(id);
  };
  cancelCopy.addEventListener('click', cancelCurrentCopy);
  copyForm.addEventListener('keydown', event => {
    if (!event.isTrusted || event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
        event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        !copySource || !weeklyReview || weeklyCopy.hidden || !copyAvailable()) return;
    const focus = document.activeElement;
    if (event.target !== focus || (focus !== cancelCopy && !weeklyCopy.contains(focus))) return;
    event.preventDefault();
    cancelCurrentCopy();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { refreshDateView(); return; }
    clearUndo();
    clearExport();
    if (!copySource) return;
    closeCopy();
    if (!busy) status.textContent = 'Copy review closed when this tab was hidden. Nothing was copied.';
  });

  window.addEventListener('pagehide', () => { clearUndo(); clearExport(); });

  editForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!editing || editForm.hidden) return;
    const { id, title, day, start, end } = editing;
    void apply({ kind: 'edit', id, expected: { title, day, start, end },
      input: { title: editTitle.value, day: editDay.value, start: editStart.value, end: editEnd.value } });
  });
  cancelEdit.addEventListener('click', () => {
    if (panel.hidden || busy || !editing) return;
    const { id } = editing;
    closeEdit();
    status.textContent = 'Study block edit canceled.';
    focusEditButton(id);
  });

  form.addEventListener('submit', event => {
    event.preventDefault();
    void apply({
      kind: 'add',
      block: { id: crypto.randomUUID(), title: title.value, day: day.value, start: start.value, end: end.value },
    });
  });

  const blockDraftDirty = () => editing !== null || copySource !== null || title.value !== '' ||
    day.value !== initialDay || start.value !== '' || end.value !== '' ||
    [day, start, end].some(input => input.validity.badInput);
  const findDisplayed = (block: StudyBlock) => {
    if (panel.hidden || document.visibilityState !== 'visible') return '';
    if (!db || !loaded.includes(block)) return 'This study block is no longer available in this tab.';
    if (busy || restoring || editing || copySource || content.inert) {
      return 'Finish what you are doing in Study Blocks before finding a block.';
    }
    if (scope !== 'all' && shownDay !== localDay(new Date())) {
      return 'The local date changed. Refresh the agenda before finding a study block.';
    }
    const detail = displayedTitles.get(block);
    if (!detail || !content.contains(detail) || detail.closest('[hidden], [inert]')) {
      if ((scope === 'past' && block.day >= shownDay) || (scope === 'upcoming' && block.day < shownDay)) {
        return 'This study block is hidden by your Study Blocks date filter.';
      }
      return titleQuery ? 'This study block is hidden by your Study Blocks title search.' :
        'This study block is hidden by your Study Blocks date filter.';
    }
    detail.focus();
    return '';
  };
  return {
    saving: () => busy,
    refreshDateView,
    findDisplayed,
    findAcknowledged(block: StudyBlock) {
      if (panel.hidden || document.visibilityState !== 'visible') return '';
      const matches = loaded.filter(candidate => candidate.id === block.id);
      const current = matches[0];
      if (matches.length !== 1 || !current || current.title !== block.title || current.day !== block.day ||
          current.start !== block.start || current.end !== block.end) {
        return 'This saved session changed or is no longer available in this tab.';
      }
      return findDisplayed(current);
    },
    restoreReady: () => db !== null && !fieldset.disabled && !busy && !restoring,
    dirty: blockDraftDirty,
    lockRestore(locked: boolean) {
      if (locked) { clearUndo(); clearExport(); }
      restoring = locked;
      fieldset.disabled = locked || !db || busy || copySource !== null;
      syncFilter();
    },
    acceptSavedBlocks(blocks: StudyBlock[]) { clearUndo(); draw(blocks); receive(blocks); },
    prepareDay(date: string) {
      if (!db || busy || restoring || panel.hidden || fieldset.disabled || !isLocalDay(date)) {
        return 'The manual study block form is unavailable. Nothing was changed.';
      }
      if (blockDraftDirty()) return 'Finish or clear your study block draft first. Nothing was changed.';
      day.value = date;
      status.textContent = 'Date copied. Add a title and times, then use Add study block when ready.';
      title.focus();
      return 'Date copied to the blank study block form. Nothing was added.';
    },
    prepare(slot: Pick<StudyBlock, 'day' | 'start' | 'end'>, inspectedTitle?: string): 'prepared' | 'dirty' | 'unavailable' {
      if (!db || busy || panel.hidden || fieldset.disabled) return 'unavailable';
      // Preserve all manual/prepared values, including partially typed native inputs.
      if ((inspectedTitle !== undefined && (editing || copySource || restoring)) ||
        title.value !== '' || day.value !== initialDay || start.value !== '' || end.value !== '' ||
        [day, start, end].some(input => input.validity.badInput)) return 'dirty';
      day.value = slot.day;
      start.value = slot.start;
      end.value = slot.end;
      if (inspectedTitle !== undefined) title.value = inspectedTitle;
      status.textContent = inspectedTitle === undefined
        ? 'Review the times and add a title. Use Add study block when ready.'
        : 'Review the copied title, date and times. Use Add study block when ready.';
      title.focus();
      return 'prepared';
    },
    reset() {
      clearUndo();
      clearExport();
      session++;
      db = null;
      busy = false;
      restoring = false;
      initialDay = '';
      loaded = [];
      displayedTitles.clear();
      scope = 'all';
      shownDay = '';
      filter.value = scope;
      search.value = '';
      searchTextInput = '';
      titleQuery = '';
      syncFilter();
      filterStatus.textContent = '';
      fieldset.disabled = true;
      closeCopy();
      closeEdit();
      form.reset();
      content.replaceChildren();
      status.textContent = '';
    },
    async show(store: PlannerStore) {
      clearUndo();
      const attempt = ++session;
      try {
        const blocks = await store.readStudyBlocks();
        if (attempt !== session) return;
        draw(blocks);
        receive(blocks);
        initialDay = localDay(new Date());
        day.value = initialDay;
        db = store;
        fieldset.disabled = false;
        syncFilter();
      } catch {
        if (attempt === session) {
          status.textContent = 'Browser storage is unavailable. Study blocks cannot be saved.';
          onReadError();
        }
      }
    },
  };
}

function wireNextStudyAction(panel: HTMLElement, findDeadline: (draft: DraftTask) => string,
  findBlock: (block: StudyBlock, day: string, timing: NextBlockTiming) => string,
  planDeadline: (task: DraftTask, day: string) => string,
  prepareTimeLeft: (block: StudyBlock, day: string) => string) {
  const section = panel.querySelector<HTMLElement>('#next-study-action');
  const refresh = section?.querySelector<HTMLButtonElement>('#next-study-refresh');
  const status = section?.querySelector<HTMLElement>('#next-study-status');
  const checked = section?.querySelector<HTMLTimeElement>('#next-study-checked');
  const details = section?.querySelector<HTMLAnchorElement>('#next-study-details');
  const find = section?.querySelector<HTMLElement>('#next-study-find');
  const findStatus = section?.querySelector<HTMLElement>('#next-study-find-status');
  if (!refresh || !status || !checked || !details || !find || !findStatus) return null;
  const localClock = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const clearNavigation = () => {
    find.replaceChildren();
    find.classList.remove('draft-controls');
    findStatus.textContent = '';
    details.removeAttribute('href');
    details.textContent = '';
    details.hidden = true;
  };
  const clear = (message = '') => {
    refresh.disabled = true;
    status.textContent = message;
    checked.removeAttribute('datetime');
    checked.textContent = '';
    clearNavigation();
  };

  return {
    refresh,
    clear,
    draw(action: ReturnType<typeof nextStudyAction>, now: Date) {
      const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const day = localDay(now);
      refresh.disabled = false;
      checked.dateTime = `${day}T${time}`;
      checked.textContent = `Checked ${localClock.format(now)} (local time)`;
      clearNavigation();
      if (action.kind === 'empty') {
        status.textContent = 'No current block, due manual deadline or upcoming manual plan in the next seven days.';
        return;
      }
      if (action.kind === 'overlap') {
        status.textContent = action.timeUncertain
          ? 'Review your study blocks. More than one matches the local clock, but their exact times could not be confirmed.'
          : 'Review your study blocks. More than one saved block is in progress now.';
      } else if (action.kind === 'block') {
        const { block, timing } = action;
        const reasons = {
          active: 'Your saved study block is in progress',
          upcoming: 'This is your next timed plan',
          'review-time': 'Review this saved time; exact timing could not be confirmed in this device’s time zone',
        };
        const reason = reasons[timing];
        status.textContent = `${block.title} · ${reason}: ${block.day}, ${block.start}–${block.end}.`;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Find this study block';
        button.addEventListener('click', () => {
          if (button.parentElement !== find || !button.isConnected || panel.hidden ||
              button.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
          findStatus.textContent = findBlock(block, day, timing);
        });
        find.append(button);
        if (timing === 'active' && remainingBlockFocusMinutes(block, now) !== null) {
          const prepare = document.createElement('button');
          prepare.type = 'button';
          prepare.textContent = 'Use time left in Focus timer';
          prepare.addEventListener('click', event => {
            if (!event.isTrusted || panel.hidden || prepare.parentElement !== find ||
                prepare.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
            findStatus.textContent = prepareTimeLeft(block, day);
          });
          find.classList.add('draft-controls');
          find.append(prepare);
        }
        return;
      } else {
        const { task, timing } = action;
        const reasons = {
          overdue: 'This is your oldest overdue manual deadline',
          today: 'Your manual deadline is due today',
          upcoming: 'This is your next manual deadline',
        };
        status.textContent = `${task.title} · ${reasons[timing]}: ${task.dueDate}.`;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Find this deadline';
        button.addEventListener('click', () => {
          if (button.parentElement !== find || !button.isConnected || panel.hidden ||
            document.visibilityState !== 'visible') return;
          findStatus.textContent = localDay(new Date()) === day ? findDeadline(task) :
            'Refresh the suggestion before finding this deadline.';
        });
        find.append(button);
        if (timing === 'upcoming') {
          const plan = document.createElement('button');
          plan.type = 'button';
          plan.textContent = 'Plan prep sessions';
          plan.addEventListener('click', event => {
            if (!event.isTrusted || panel.hidden || plan.parentElement !== find ||
                plan.closest('[hidden], [inert]') || document.visibilityState !== 'visible') return;
            findStatus.textContent = planDeadline(task, day);
          });
          find.classList.add('draft-controls');
          find.append(plan);
        }
        return;
      }
      details.href = '#study-blocks';
      details.textContent = 'Go to study blocks';
      details.hidden = false;
    },
  };
}



type DeadlineActivityKind = DraftAction['kind'] | 'add-week' | 'undo-remove';
type ManualPlannerActivityKind = DeadlineActivityKind | `block-${StudyBlockActivityKind}`;
type ManualPlannerActivityFilter = DeadlineActivityKind | 'all' | 'study-blocks';

function wireManualPlannerActivity() {
  const list = document.getElementById('manual-deadline-activity-items');
  const empty = document.getElementById('manual-deadline-activity-empty');
  const filter = document.querySelector<HTMLSelectElement>('#manual-deadline-activity-filter');
  const results = document.getElementById('manual-deadline-activity-results');
  const labels: Record<ManualPlannerActivityKind, string> = {
    add: 'Add deadline', edit: 'Edit deadline', complete: 'Mark deadline done', reopen: 'Reopen deadline',
    snooze: 'Snooze deadline', unsnooze: 'Unsnooze deadline', remove: 'Remove deadline',
    'add-week': 'Add reviewed study sessions',
    'undo-remove': 'Restore removed deadline',
    'block-add': 'Add study block',
    'block-edit': 'Edit study block',
    'block-remove': 'Remove study block',
    'block-undo-remove': 'Restore removed study block',
    'block-copy': 'Copy study block',
    'block-copy-weekly': 'Add weekly study block copies',
  };
  let generation = 0;
  let selected: ManualPlannerActivityFilter = 'all';

  const draw = () => {
    if (!list || !empty) return;
    const receipts = list.querySelectorAll<HTMLLIElement>(':scope > li');
    let shown = 0;
    for (const receipt of receipts) {
      const action = receipt.dataset.action;
      receipt.hidden = selected !== 'all' && (selected === 'study-blocks'
        ? action !== 'add-week' && !action?.startsWith('block-')
        : action !== selected);
      if (!receipt.hidden) shown++;
    }
    empty.hidden = receipts.length !== 0;
    if (filter) filter.disabled = receipts.length === 0;
    const message = !receipts.length ? '' : shown
      ? `Showing ${shown} of ${receipts.length} recent saves in this tab.`
      : `No matching saves. Recent saves in this tab: ${receipts.length}.`;
    if (results && results.textContent !== message) results.textContent = message;
  };
  const clear = () => {
    generation++;
    selected = 'all';
    if (filter) filter.value = 'all';
    list?.replaceChildren();
    draw();
  };
  filter?.addEventListener('change', () => {
    if (!list || !filter.isConnected || filter.disabled || filter.closest('[hidden], [inert]') ||
        document.visibilityState !== 'visible') return;
    const value = filter.value;
    if (value !== 'all' && value !== 'study-blocks' && (!Object.hasOwn(labels, value) || value.startsWith('block-'))) return;
    selected = value as ManualPlannerActivityFilter;
    draw();
  });
  window.addEventListener('pagehide', clear);

  return {
    clear,
    begin(kind: ManualPlannerActivityKind) {
      const current = generation;
      return () => {
        if (current !== generation || !list || !empty) return;
        const receipt = document.createElement('li');
        receipt.dataset.action = kind;
        receipt.textContent = labels[kind];
        list.prepend(receipt);
        if (list.childElementCount > 10) list.lastElementChild?.remove();
        draw();
      };
    },
  };
}

function wireManualDeadlineCalendar(panel: HTMLElement) {
  const open = panel.querySelector<HTMLButtonElement>('#manual-deadline-ics-open');
  const section = panel.querySelector<HTMLElement>('#manual-deadline-ics-steps');
  const choices = panel.querySelector<HTMLFieldSetElement>('#manual-deadline-ics-choices');
  const list = panel.querySelector<HTMLElement>('#manual-deadline-ics-list');
  const review = panel.querySelector<HTMLButtonElement>('#manual-deadline-ics-review');
  const reviewed = panel.querySelector<HTMLElement>('#manual-deadline-ics-reviewed');
  const summary = panel.querySelector<HTMLElement>('#manual-deadline-ics-summary');
  const download = panel.querySelector<HTMLAnchorElement>('#manual-deadline-ics-download');
  const changeSelection = panel.querySelector<HTMLButtonElement>('#manual-deadline-ics-change');
  const cancel = panel.querySelector<HTMLButtonElement>('#manual-deadline-ics-cancel');
  const status = panel.querySelector<HTMLElement>('#manual-deadline-ics-status');
  if (!open || !section || !choices || !list || !review || !reviewed || !summary ||
    !download || !changeSelection || !cancel || !status) return (_tasks: readonly DraftTask[] | null) => {};

  let tasks: readonly DraftTask[] | null = null;
  let objectUrl: string | null = null;
  let selection: { source: readonly DraftTask[]; indices: ReadonlySet<number> } | null = null;
  const clearPrepared = () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    selection = null;
    download.removeAttribute('href');
    reviewed.hidden = true;
    summary.replaceChildren();
  };
  const clear = () => {
    clearPrepared();
    section.hidden = true;
    choices.hidden = false;
    choices.disabled = false;
    review.disabled = true;
    list.replaceChildren();
    status.textContent = '';
    open.disabled = !tasks?.some(isCalendarMarker);
  };

  const canSelect = () => !panel.hidden && !section.hidden && !choices.hidden && tasks !== null;
  const rows = () => Array.from(list.querySelectorAll<HTMLInputElement>('input[type=checkbox]'));
  const checked = () => rows().filter(box => box.checked);
  const updateSelection = () => {
    const count = checked().length;
    for (const box of rows()) box.disabled = !box.checked && count >= MAX_DEADLINES_PER_ICS;
    review.disabled = count < 1 || count > MAX_DEADLINES_PER_ICS;
    status.textContent = `${count} of ${MAX_DEADLINES_PER_ICS} possible deadlines selected.`;
  };

  const drawChoices = (source: readonly DraftTask[], indices?: ReadonlySet<number>) => {
    for (const [index, task] of source.entries()) {
      if (!isCalendarMarker(task)) continue;
      const row = document.createElement('li');
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = String(index);
      input.checked = indices?.has(index) ?? false;
      label.append(input, ` ${task.title} · ${task.dueDate}`);
      row.append(label);
      list.append(row);
    }
    updateSelection();
  };

  open.addEventListener('click', () => {
    if (panel.hidden || !tasks || open.disabled) return;
    clear();
    section.hidden = false;
    drawChoices(tasks);
    rows()[0]?.focus();
  });
  list.addEventListener('change', () => { if (canSelect()) updateSelection(); });
  review.addEventListener('click', () => {
    if (!canSelect() || !tasks || review.disabled) return;
    const selected = checked();
    if (selected.length < 1 || selected.length > MAX_DEADLINES_PER_ICS) return;
    const source = tasks;
    const indices = new Set(selected.map(box => Number(box.value)));
    const markers = [...indices].flatMap(index => {
      const task = source[index];
      return task ? [{ title: task.title, dueDate: task.dueDate }] : [];
    });
    if (markers.length !== selected.length) return;
    try {
      const file = buildManualDeadlineIcs(markers, new Date());
      objectUrl = URL.createObjectURL(new Blob([file], { type: 'text/calendar;charset=utf-8' }));
    } catch {
      status.textContent = 'Could not prepare the selected deadlines. Nothing was downloaded.';
      return;
    }
    for (const marker of markers) {
      const item = document.createElement('li');
      item.textContent = `${marker.title} · ${marker.dueDate}`;
      summary.append(item);
    }
    selection = { source, indices };
    choices.hidden = true;
    list.replaceChildren();
    download.href = objectUrl;
    reviewed.hidden = false;
    status.textContent = 'Review the selected titles and dates before downloading.';
    cancel.focus();
  });
  changeSelection.addEventListener('click', event => {
    const current = selection;
    if (!event.isTrusted || !current || current.source !== tasks || !objectUrl ||
        panel.hidden || section.hidden || reviewed.hidden || document.visibilityState !== 'visible') return;
    clearPrepared();
    choices.hidden = false;
    drawChoices(current.source, current.indices);
    checked()[0]?.focus();
  });
  download.addEventListener('click', event => {
    if (!objectUrl || panel.hidden || section.hidden || reviewed.hidden || !selection ||
        selection.source !== tasks) event.preventDefault();
  });
  cancel.addEventListener('click', () => {
    if (panel.hidden || section.hidden) return;
    clear();
    status.textContent = 'Calendar export discarded.';
    open.focus();
  });
  window.addEventListener('pagehide', clear);
  return (next: readonly DraftTask[] | null) => {
    if (next === tasks) return;
    const restoreFocus = next !== null && section.contains(document.activeElement);
    tasks = next;
    clear();
    if (restoreFocus && !open.disabled) open.focus();
  };
}

function wireManualPlannerCopy(panel: HTMLElement) {
  const prepare = panel.querySelector<HTMLButtonElement>('#manual-planner-copy-prepare');
  const includeSubjects = panel.querySelector<HTMLInputElement>('#manual-planner-copy-subjects');
  const cancel = panel.querySelector<HTMLButtonElement>('#manual-planner-copy-cancel');
  const download = panel.querySelector<HTMLAnchorElement>('#manual-planner-copy-download');
  const status = panel.querySelector<HTMLElement>('#manual-planner-copy-status');
  const preview = panel.querySelector<HTMLDetailsElement>('#manual-planner-copy-preview');
  const details = wirePlannerCopyDetails(panel, 'manual-planner-copy');
  if (!prepare || !cancel || !download || !status || !preview || !details || !includeSubjects) return (_store: PlannerStore | null) => {};

  let store: PlannerStore | null = null;
  let generation = 0;
  let preparing = false;
  let objectUrl: string | undefined;
  let inspection: ManualPlannerInspection | undefined;
  const clear = () => {
    generation++;
    preparing = false;
    prepare.removeAttribute('aria-disabled');
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    download.removeAttribute('href');
    download.removeAttribute('download');
    download.hidden = true;
    cancel.hidden = true;
    inspection = undefined;
    preview.hidden = true;
    preview.open = false;
    details.clear();
    prepare.disabled = includeSubjects.disabled = !store;
    status.textContent = '';
  };
  includeSubjects.addEventListener('change', clear);
  preview.addEventListener('toggle', () => {
    if (inspection && preview.open && !preview.closest('[hidden], [inert]')) details.draw(inspection);
    else details.clear();
  });
  prepare.addEventListener('click', async () => {
    if (!store || panel.hidden || prepare.disabled || preparing) return;
    clear();
    const current = generation;
    preparing = true;
    prepare.setAttribute('aria-disabled', 'true');
    cancel.hidden = false;
    status.textContent = 'Reading the saved manual planner on this browser…';
    try {
      const choice = includeSubjects.checked;
      const copy = await store.prepareManualCopy(choice);
      if (current !== generation || panel.hidden) return;
      const bytes = new TextEncoder().encode(copy.json);
      inspection = inspectManualPlannerCopy(bytes);
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
      const utcStamp = new Date().toISOString().replace(/:/g, '-');
      download.download = `symind-manual-planner-${utcStamp}.json`;
      download.href = objectUrl;
      download.hidden = false;
      preview.hidden = false;
      status.textContent = `Prepared ${copy.deadlines} manual deadline(s), ${copy.blocks} study block(s) and ` +
        (copy.hasPreferredHours ? 'saved preferred hours.' : 'no saved preferred hours.') +
        (copy.savedSubjectCount === undefined ? '' : ` Included separately saved subject names: ${copy.savedSubjectCount}.`) +
        ' Review the contents, download the prepared copy, or discard it. Later edits will not change this copy.';
    } catch {
      if (current !== generation || panel.hidden) return;
      clear();
      status.textContent = 'Could not prepare a verified copy of the saved manual planner.';
    } finally {
      if (current === generation) {
        preparing = false;
        prepare.removeAttribute('aria-disabled');
      }
    }
  });
  cancel.addEventListener('click', () => {
    if (cancel.hidden || panel.hidden) return;
    const restoreFocus = document.activeElement === cancel;
    clear();
    status.textContent = 'Prepared copy discarded.';
    if (restoreFocus) prepare.focus();
  });
  download.addEventListener('click', event => {
    if (!objectUrl || panel.hidden || !store) event.preventDefault();
  });
  window.addEventListener('pagehide', clear);
  return (next: PlannerStore | null) => { store = next; includeSubjects.checked = false; clear(); };
}

type AppendCopyDeadlines = (rows: readonly DraftDetails[], mayWrite: () => boolean) => Promise<string>;

type ManualPlannerInspection = ReturnType<typeof inspectManualPlannerCopy>;

function renderPlannerCopyRows(items: string[]) {
  return items.map(text => {
    const row = document.createElement('li');
    row.textContent = text;
    return row;
  });
}

function wirePlannerCopyDetails(
  panel: HTMLElement, prefix: 'manual-planner-copy' | 'manual-planner-inspect' | 'manual-planner-restore',
) {
  const hours = panel.querySelector<HTMLElement>(`#${prefix}-hours`);
  const deadlines = panel.querySelector<HTMLElement>(`#${prefix}-deadlines`);
  const blocks = panel.querySelector<HTMLElement>(`#${prefix}-blocks`);
  const moreDeadlines = panel.querySelector<HTMLElement>(`#${prefix}-more-deadlines`);
  const moreBlocks = panel.querySelector<HTMLElement>(`#${prefix}-more-blocks`);
  if (!hours || !deadlines || !blocks || !moreDeadlines || !moreBlocks) return null;

  const subjects = document.createElement('section');
  const subjectSummary = document.createElement('p');
  const subjectNames = document.createElement('ul');
  subjects.append(subjectSummary, subjectNames);
  subjects.hidden = true;
  hours.after(subjects);

  const range = (count: number, shown: number, noun: string, offset: number) => {
    if (!count) return '';
    if (!shown) return `No ${noun}s on this page.`;
    return shown === 1 ? `Showing ${noun} ${offset + 1} of ${count}.` :
      `Showing ${noun}s ${offset + 1}–${offset + shown} of ${count}.`;
  };
  const drawBlocks = (copy: ManualPlannerInspection, offset?: number) => {
    const displayed = renderPlannerCopyRows(copy.blocks.map(({ title, day, start, end }) =>
      `${title} · ${day} · ${start}–${end}`));
    blocks.replaceChildren(...displayed);
    const more = copy.blockCount - displayed.length;
    moreBlocks.textContent = offset !== undefined ? range(copy.blockCount, displayed.length, 'study block', offset) :
      more ? `${more} more study block(s) not shown.` : '';
    return displayed;
  };
  const drawDeadlines = (copy: ManualPlannerInspection, offset?: number) => {
    const deadlineRows = copy.deadlines.map(({ title, subject, dueDate, completed, snoozedUntil }) =>
      `${title} · Due ${dueDate} · ${subject || 'No subject'} · ` +
      (completed ? 'Completed' : snoozedUntil ? `Snoozed until ${snoozedUntil}` : 'Open'));
    deadlines.replaceChildren(...renderPlannerCopyRows(deadlineRows));
    const moreDeadlineCount = copy.deadlineCount - deadlineRows.length;
    moreDeadlines.textContent = offset !== undefined ? range(copy.deadlineCount, deadlineRows.length, 'deadline', offset) :
      moreDeadlineCount ? `${moreDeadlineCount} more deadline(s) not shown.` : '';
  };
  return {
    drawBlocks,
    drawDeadlines,
    clear() {
      hours.textContent = '';
      subjects.hidden = true;
      subjectNames.replaceChildren();
      subjectSummary.textContent = '';
      moreDeadlines.textContent = '';
      moreBlocks.textContent = '';
      deadlines.replaceChildren();
      blocks.replaceChildren();
    },
    draw(copy: ManualPlannerInspection, offset?: number, blockOffset = offset) {
      drawDeadlines(copy, offset);
      const names = copy.savedSubjectNames;
      subjects.hidden = names === undefined;
      subjectSummary.textContent = names ? `Separately saved subject names in the file: ${names.length}.` : '';
      subjectNames.replaceChildren(...renderPlannerCopyRows(names ?? []));
      hours.textContent = copy.preferredStudyHours
        ? `Preferred study hours in the file: ${copy.preferredStudyHours.start}–${copy.preferredStudyHours.end}.`
        : 'No preferred study hours in the file.';
      return drawBlocks(copy, blockOffset);
    },
  };
}

function wirePlannerCopyInspection(panel: HTMLElement, append: AppendCopyDeadlines,
  prepareBlock: (block: ManualPlannerInspection['blocks'][number]) => string,
  prepareHours: (hours: StudyHours) => string,
  appendBlocks: (rows: readonly StudyBlockDetails[], mayWrite: () => boolean) => Promise<{ added: boolean; message: string }>) {
  const chooser = panel.querySelector<HTMLInputElement>('#manual-planner-inspect-file');
  const dismiss = panel.querySelector<HTMLButtonElement>('#manual-planner-inspect-clear');
  const status = panel.querySelector<HTMLElement>('#manual-planner-inspect-status');
  const result = panel.querySelector<HTMLElement>('#manual-planner-inspect-result');
  const details = wirePlannerCopyDetails(panel, 'manual-planner-inspect');
  const hoursSummary = result?.querySelector<HTMLElement>('#manual-planner-inspect-hours');
  const blockSummary = result?.querySelector<HTMLElement>('#manual-planner-inspect-more-blocks');
  const deadlineSummary = result?.querySelector<HTMLElement>('#manual-planner-inspect-more-deadlines');
  const selection = panel.querySelector<HTMLFieldSetElement>('#manual-planner-inspect-select');
  const options = panel.querySelector<HTMLElement>('#manual-planner-inspect-options');
  const preview = panel.querySelector<HTMLButtonElement>('#manual-planner-inspect-review-action');
  const reviewPanel = panel.querySelector<HTMLElement>('#manual-planner-inspect-review');
  const reviewedRows = panel.querySelector<HTMLElement>('#manual-planner-inspect-review-rows');
  const cancel = panel.querySelector<HTMLButtonElement>('#manual-planner-inspect-review-cancel');
  const confirm = panel.querySelector<HTMLButtonElement>('#manual-planner-inspect-review-confirm');
  if (!chooser || !dismiss || !status || !result || !details || !hoursSummary || !blockSummary || !deadlineSummary ||
    !selection || !options || !preview || !reviewPanel || !reviewedRows || !cancel || !confirm) {
    return () => {};
  }
  const hoursAction = document.createElement('div');
  hoursSummary.after(hoursAction);
  const blockTools = document.createElement('div');
  blockTools.setAttribute('role', 'group');
  blockTools.setAttribute('aria-label', 'Study block preview pages');
  blockTools.hidden = true;
  blockSummary.after(blockTools);
  const blockRecovery = document.createElement('div');
  blockRecovery.hidden = true;
  const blockSelectionStatus = document.createElement('p');
  blockSelectionStatus.setAttribute('aria-live', 'polite');
  const reviewBlocks = document.createElement('button');
  reviewBlocks.type = 'button';
  reviewBlocks.textContent = 'Review selected study blocks';
  const blockReviewPanel = document.createElement('section');
  blockReviewPanel.setAttribute('aria-label', 'Review new local study blocks');
  blockReviewPanel.hidden = true;
  const blockReviewHelp = document.createElement('p');
  blockReviewHelp.textContent = 'These are new blocks with new local IDs. A duplicate or overlap prevents the whole selection from being added.';
  const blockReviewRows = document.createElement('ul');
  const cancelBlocks = document.createElement('button');
  cancelBlocks.type = 'button';
  cancelBlocks.textContent = 'Cancel study block recovery';
  const confirmBlocks = document.createElement('button');
  confirmBlocks.type = 'button';
  confirmBlocks.textContent = 'Add reviewed study blocks';
  blockReviewPanel.append(blockReviewHelp, blockReviewRows, cancelBlocks, ' ', confirmBlocks);
  blockRecovery.append(blockSelectionStatus, reviewBlocks, blockReviewPanel);
  blockTools.after(blockRecovery);
  const deadlineTools = document.createElement('div');
  deadlineTools.setAttribute('role', 'group');
  deadlineTools.setAttribute('aria-label', 'Deadline preview pages');
  deadlineTools.hidden = true;
  options.before(deadlineTools);
  let updateBlockTools = () => {};
  let updateDeadlineTools = () => {};

  let generation = 0;
  let sending = false;
  let picks: { ordinal: number; checked: HTMLInputElement; details: DraftDetails }[] = [];
  let otherPages = new Map<number, DraftDetails>();
  let reviewed: DraftDetails[] | null = null;
  const pickedBlocks = new Map<number, StudyBlockDetails>();
  let blockButtons: { ordinal: number; button: HTMLButtonElement }[] = [];
  let reviewedBlocks: readonly StudyBlockDetails[] | null = null;
  const describeBlock = ({ title, day, start, end }: StudyBlockDetails) => `${title} · ${day} · ${start}–${end}`;
  const selectedBlocks = () => [...pickedBlocks].sort(([a], [b]) => a - b).map(([, block]) => block);
  const blockAvailable = () => !panel.hidden && !result.hidden && !blockRecovery.hidden && !document.hidden;
  const refreshBlockSelection = () => {
    const locked = sending || reviewed !== null || reviewedBlocks !== null;
    reviewBlocks.disabled = locked || pickedBlocks.size === 0;
    confirmBlocks.disabled = cancelBlocks.disabled = sending || reviewedBlocks === null;
    for (const { ordinal, button } of blockButtons) {
      const selected = pickedBlocks.has(ordinal);
      button.disabled = locked;
      button.setAttribute('aria-pressed', String(selected));
    }
    const text = `${pickedBlocks.size} of ${MAX_STUDY_BLOCKS_FROM_COPY} study blocks selected for recovery. Nothing was saved.`;
    if (!blockRecovery.hidden && blockSelectionStatus.textContent !== text) blockSelectionStatus.textContent = text;
  };
  // The ordinal belongs only to this loaded copy, never to a title or an ID
  // in the destination. Preserve selections on pages no longer visible.
  const selectedRows = () => {
    const rows = new Map(otherPages);
    for (const { ordinal, checked, details } of picks) {
      if (checked.checked) rows.set(ordinal, details);
      else rows.delete(ordinal);
    }
    return [...rows].sort(([one], [two]) => one - two);
  };
  const selected = () => selectedRows().map(([, details]) => details);
  const available = () => !panel.hidden && !result.hidden && !selection.hidden && document.visibilityState === 'visible';
  const updateSelection = () => {
    const count = selected().length;
    preview.disabled = sending || reviewedBlocks !== null || count < 1 || count > MAX_DEADLINES_FROM_COPY;
    refreshBlockSelection();
  };
  const clearReview = () => {
    reviewed = null;
    reviewedBlocks = null;
    reviewPanel.hidden = true;
    reviewedRows.replaceChildren();
    blockReviewPanel.hidden = true;
    blockReviewRows.replaceChildren();
    updateSelection();
    confirm.disabled = true;
    cancel.disabled = true;
    updateBlockTools();
    updateDeadlineTools();
  };
  const setSending = (pending: boolean) => {
    sending = pending;
    chooser.disabled = pending;
    dismiss.disabled = pending;
    selection.disabled = pending;
    confirm.disabled = pending || !reviewed;
    cancel.disabled = confirm.disabled;
    updateSelection();
    updateBlockTools();
    updateDeadlineTools();
  };
  const clear = () => {
    generation++;
    chooser.value = '';
    dismiss.hidden = true;
    result.hidden = true;
    selection.hidden = true;
    picks = [];
    otherPages = new Map();
    options.replaceChildren();
    deadlineTools.hidden = true;
    deadlineTools.className = '';
    deadlineTools.replaceChildren();
    updateDeadlineTools = () => {};
    blockTools.hidden = true;
    blockTools.className = '';
    blockTools.replaceChildren();
    blockRecovery.hidden = true;
    pickedBlocks.clear();
    blockButtons = [];
    blockSelectionStatus.textContent = '';
    blockSummary.removeAttribute('aria-live');
    blockSummary.removeAttribute('tabindex');
    updateBlockTools = () => {};
    clearReview();
    setSending(false);
    status.textContent = '';
    details.clear();
    hoursAction.replaceChildren();
  };

  const describeDeadline = ({ title, subject, dueDate }: DraftDetails) =>
    `${title} · Due ${dueDate} · ${subject || 'No subject'}`;
  chooser.addEventListener('change', async () => {
    if (sending) return;
    const file = chooser.files?.[0];
    clear();
    if (!file || panel.hidden) return;
    const current = generation;
    dismiss.hidden = false;
    status.textContent = 'Reading the selected file on this browser…';
    try {
      if (file.size > MAX_MANUAL_PLANNER_COPY_BYTES) throw new Error('Unverified copy');
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (current !== generation || panel.hidden) return;
      const pages = openManualPlannerRestoreReview(bytes);
      const first = pages.page(0);
      if (!first) throw new Error('Unverified copy');
      const { copy } = first;
      let blockPage = first;
      let blockIndex = 0;
      const hasMoreBlocks = () => blockPage.offset + blockPage.copy.blocks.length < copy.blockCount;
      const pageableBlocks = hasMoreBlocks();
      const blockRows = details.draw(copy, undefined, pageableBlocks ? first.offset : undefined);
      const hours = copy.preferredStudyHours;
      if (hours) {
        const draft = document.createElement('button');
        draft.type = 'button';
        draft.textContent = 'Copy hours to planner form';
        draft.setAttribute('aria-describedby', hoursSummary.id);
        draft.addEventListener('click', event => {
          if (!event.isTrusted || current !== generation || sending || reviewed || reviewedBlocks || panel.hidden || result.hidden ||
              document.visibilityState !== 'visible' || !hoursAction.contains(draft) || draft.closest('[hidden], [inert]')) return;
          status.textContent = prepareHours(hours);
        });
        hoursAction.append(draft);
      }
      const bindBlockRows = (page: typeof blockPage, rows: HTMLLIElement[]) => {
        blockButtons = [];
        page.copy.blocks.forEach((block, index) => {
          const row = rows[index];
          if (!row) return;
          const draft = document.createElement('button');
          draft.type = 'button';
          draft.textContent = 'Copy to new block draft';
          draft.setAttribute('aria-label', `Copy to new block draft: ${block.title} · ${block.day} · ${block.start}–${block.end}`);
          draft.addEventListener('click', event => {
            if (!event.isTrusted || current !== generation || blockPage !== page || sending || reviewed || reviewedBlocks ||
                panel.hidden || result.hidden || document.visibilityState !== 'visible' ||
                !result.contains(draft) || draft.closest('[hidden], [inert]')) return;
            status.textContent = prepareBlock(block);
          });
          const pick = document.createElement('button');
          pick.type = 'button';
          pick.textContent = 'Select block for recovery';
          pick.setAttribute('aria-label', `Select block for recovery: ${describeBlock(block)}`);
          const ordinal = page.offset + index;
          blockButtons.push({ ordinal, button: pick });
          pick.addEventListener('click', event => {
            if (!event.isTrusted || current !== generation || blockPage !== page || sending || reviewed || reviewedBlocks ||
                !blockAvailable() || !result.contains(pick) || pick.closest('[hidden], [inert]')) return;
            if (!pickedBlocks.delete(ordinal)) {
              if (pickedBlocks.size === MAX_STUDY_BLOCKS_FROM_COPY) {
                status.textContent = 'Choose no more than five study blocks. Nothing was saved.';
                return;
              }
              pickedBlocks.set(ordinal, block);
            }
            refreshBlockSelection();
          });
          row.append(' · ', draft, ' · ', pick);
        });
        refreshBlockSelection();
      };
      blockRecovery.hidden = !blockRows.length;
      bindBlockRows(first, blockRows);
      if (pageableBlocks) {
        const previous = document.createElement('button');
        const next = document.createElement('button');
        previous.textContent = 'Previous study blocks';
        next.textContent = 'Next study blocks';
        for (const button of [previous, next]) {
          button.type = 'button';
          button.setAttribute('aria-controls', 'manual-planner-inspect-blocks');
        }
        blockSummary.setAttribute('aria-live', 'polite');
        blockSummary.tabIndex = -1;
        updateBlockTools = () => {
          previous.disabled = sending || Boolean(reviewed || reviewedBlocks) || blockIndex === 0;
          next.disabled = sending || Boolean(reviewed || reviewedBlocks) || !hasMoreBlocks();
        };
        const go = (event: MouseEvent, button: HTMLButtonElement, step: number) => {
          if (!event.isTrusted || current !== generation || sending || reviewed || reviewedBlocks || panel.hidden || result.hidden ||
              document.visibilityState !== 'visible' || button.disabled || !blockTools.contains(button) ||
              button.closest('[hidden], [inert]')) return;
          const page = pages.page(blockIndex + step);
          if (!page?.copy.blocks.length) return;
          const handoff = document.activeElement === button;
          blockPage = page;
          blockIndex += step;
          bindBlockRows(page, details.drawBlocks(page.copy, page.offset));
          updateBlockTools();
          if (handoff && button.disabled) blockSummary.focus();
        };
        previous.addEventListener('click', event => go(event, previous, -1));
        next.addEventListener('click', event => go(event, next, 1));
        blockTools.replaceChildren(previous, next);
        blockTools.className = 'draft-controls';
        blockTools.hidden = false;
        updateBlockTools();
      }
      const drawPicks = (page: typeof first) => {
        options.replaceChildren();
        picks = page.copy.deadlines.map(({ title, subject, dueDate }, index) => {
          const ordinal = page.offset + index;
          const existing = otherPages.get(ordinal);
          const details = existing ?? { title, subject, dueDate };
          const label = document.createElement('label');
          const checked = document.createElement('input');
          checked.type = 'checkbox';
          checked.checked = existing !== undefined;
          label.append(checked, ` ${ordinal + 1}. ${describeDeadline(details)}`);
          const row = document.createElement('div');
          row.append(label);
          options.append(row);
          return { ordinal, checked, details };
        });
        updateSelection();
      };
      drawPicks(first);
      if (copy.deadlineCount > copy.deadlines.length) {
        details.drawDeadlines(copy, first.offset);
        let pageIndex = 0;
        let page = first;
        const previous = document.createElement('button');
        const next = document.createElement('button');
        previous.textContent = 'Previous deadlines';
        next.textContent = 'Next deadlines';
        for (const button of [previous, next]) {
          button.type = 'button';
          button.setAttribute('aria-controls', 'manual-planner-inspect-deadlines manual-planner-inspect-options');
        }
        updateDeadlineTools = () => {
          previous.disabled = sending || Boolean(reviewed || reviewedBlocks) || pageIndex === 0;
          next.disabled = sending || Boolean(reviewed || reviewedBlocks) || page.offset + page.copy.deadlines.length >= copy.deadlineCount;
        };
        const go = (event: MouseEvent, button: HTMLButtonElement, step: number) => {
          if (!event.isTrusted || current !== generation || sending || reviewed || reviewedBlocks || !available() || button.disabled ||
              !deadlineTools.contains(button) || button.closest('[hidden], [inert]')) return;
          const target = pages.page(pageIndex + step);
          if (!target?.copy.deadlines.length) return;
          const handoff = document.activeElement === button;
          otherPages = new Map(selectedRows());
          page = target;
          pageIndex += step;
          details.drawDeadlines(target.copy, target.offset);
          drawPicks(target);
          updateDeadlineTools();
          status.textContent = `${deadlineSummary.textContent} ${selected().length} selected. Nothing was saved.`;
          if (handoff && button.disabled) picks[0]?.checked.focus();
        };
        previous.addEventListener('click', event => go(event, previous, -1));
        next.addEventListener('click', event => go(event, next, 1));
        deadlineTools.replaceChildren(previous, next);
        deadlineTools.className = 'draft-controls';
        deadlineTools.hidden = false;
        updateDeadlineTools();
      }
      selection.hidden = picks.length === 0;
      status.textContent = `File preview: ${copy.deadlineCount} deadline(s), ${copy.blockCount} study block(s). Nothing was saved.`;
      result.hidden = false;
    } catch {
      if (current === generation && !panel.hidden) {
        status.textContent = 'Could not read this copy. Choose an original, unedited export of 512 KiB or less.';
      }
    }
  });
  options.addEventListener('change', () => {
    if (!available() || sending) return;
    clearReview();
    updateSelection();
    const count = selected().length;
    status.textContent = count > MAX_DEADLINES_FROM_COPY
      ? 'Choose no more than five deadlines. Nothing was saved.'
      : `${count} selected. Nothing was saved.`;
  });
  preview.addEventListener('click', () => {
    const rows = selected();
    if (!available() || sending || preview.disabled || rows.length < 1 || rows.length > MAX_DEADLINES_FROM_COPY) return;
    reviewed = rows;
    refreshBlockSelection();
    reviewedRows.replaceChildren(...renderPlannerCopyRows(rows.map(describeDeadline)));
    reviewPanel.hidden = false;
    confirm.disabled = false;
    cancel.disabled = false;
    updateBlockTools();
    updateDeadlineTools();
    cancel.focus();
  });
  cancel.addEventListener('click', () => {
    if (!available() || sending || reviewPanel.hidden) return;
    clearReview();
    preview.focus();
    status.textContent = 'Deadline copy canceled. Nothing was saved.';
  });
  confirm.addEventListener('click', async () => {
    const rows = reviewed;
    const current = generation;
    const stillReviewed = () => {
      if (!rows || rows !== reviewed || current !== generation || !available() || reviewPanel.hidden) return false;
      const now = selected();
      return now.length === rows.length && now.every((details, index) => details === rows[index]);
    };
    if (sending || confirm.disabled || !rows) return;
    if (!stillReviewed()) {
      clearReview();
      updateSelection();
      if (available()) status.textContent = 'The selection changed. Review it again. Nothing was saved.';
      return;
    }
    setSending(true);
    const message = await append(rows, stillReviewed);
    if (current !== generation || !available() || rows !== reviewed) return;
    const focused = document.activeElement;
    clearReview();
    setSending(false);
    status.textContent = message;
    if (focused === confirm || focused === document.body) preview.focus();
  });
  reviewBlocks.addEventListener('click', event => {
    if (!event.isTrusted || !blockAvailable() || reviewBlocks.disabled || sending || reviewed || reviewedBlocks) return;
    reviewedBlocks = selectedBlocks();
    status.textContent = '';
    blockReviewRows.replaceChildren(...renderPlannerCopyRows(reviewedBlocks.map(describeBlock)));
    blockReviewPanel.hidden = false;
    updateSelection();
    updateBlockTools();
    cancelBlocks.focus();
  });
  cancelBlocks.addEventListener('click', event => {
    if (!event.isTrusted || !blockAvailable() || sending || !reviewedBlocks) return;
    clearReview();
    status.textContent = 'Study block recovery canceled. Nothing was saved.';
    reviewBlocks.focus();
  });
  confirmBlocks.addEventListener('click', async event => {
    const rows = reviewedBlocks;
    const at = generation;
    // The picker resets when inspection begins. Review is bound to the
    // loaded generation and exact preview rows, not the empty native input.
    const stillReviewed = () => {
      if (!rows || rows !== reviewedBlocks || at !== generation || !blockAvailable() || blockReviewPanel.hidden) return false;
      const selected = selectedBlocks();
      return rows.length === selected.length && rows.every((block, index) => block === selected[index]);
    };
    if (!event.isTrusted || !rows || sending || confirmBlocks.disabled || !stillReviewed()) return;
    setSending(true);
    const outcome = await appendBlocks(rows, stillReviewed);
    if (at !== generation || !blockAvailable() || reviewedBlocks !== rows) return;
    if (outcome.added) pickedBlocks.clear();
    clearReview();
    setSending(false);
    status.textContent = outcome.message;
    if (reviewBlocks.disabled) chooser.focus();
    else reviewBlocks.focus();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    clearReview();
    setSending(false);
  });
  dismiss.addEventListener('click', () => {
    if (dismiss.hidden || panel.hidden || sending) return;
    const restoreFocus = document.activeElement === dismiss;
    clear();
    status.textContent = 'File preview cleared.';
    if (restoreFocus) chooser.focus();
  });
  window.addEventListener('pagehide', clear);
  return clear;
}

type ConfirmLocalRestore = (bytes: Uint8Array, includesSubjects: boolean) => Promise<'blocked' | 'occupied' | 'restored' | 'failed' | 'stale'>;

function wireManualPlannerRestore(
  panel: HTMLElement, restore: ConfirmLocalRestore,
  checkDestination: (includesSubjects: boolean) => Promise<ManualRestoreDestination | null>,
) {
  const chooser = panel.querySelector<HTMLInputElement>('#manual-planner-restore-file');
  const review = panel.querySelector<HTMLElement>('#manual-planner-restore-review');
  const cancel = panel.querySelector<HTMLButtonElement>('#manual-planner-restore-cancel');
  const confirm = panel.querySelector<HTMLButtonElement>('#manual-planner-restore-confirm');
  const status = panel.querySelector<HTMLElement>('#manual-planner-restore-status');
  const check = panel.querySelector<HTMLButtonElement>('#manual-planner-restore-check');
  const checkStatus = panel.querySelector<HTMLElement>('#manual-planner-restore-check-status');
  const details = wirePlannerCopyDetails(panel, 'manual-planner-restore');
  const links = panel.querySelector<HTMLElement>('#manual-planner-restore-links');
  const deadlinesLink = links?.querySelector<HTMLAnchorElement>('[href="#draft-groups"]');
  const blocksLink = links?.querySelector<HTMLAnchorElement>('[href="#study-blocks"]');
  const hoursLink = links?.querySelector<HTMLAnchorElement>('[href="#study-hours-form"]');
  if (!chooser || !review || !cancel || !confirm || !status || !details || !check || !checkStatus ||
      !links || !deadlinesLink || !blocksLink || !hoursLink) return () => {};

  type RestoreReview = {
    bytes: Uint8Array; copy: ManualPlannerInspection;
    pages: ReturnType<typeof openManualPlannerRestoreReview>; index: number;
  };
  const pageTools = document.createElement('div');
  pageTools.setAttribute('role', 'group');
  pageTools.setAttribute('aria-label', 'Restore review pages');
  pageTools.hidden = true;
  check.before(pageTools);
  let generation = 0;
  let reviewed: RestoreReview | undefined;
  let sending = false;
  const drawPage = (snapshot: RestoreReview) => {
    const page = snapshot.pages.page(snapshot.index);
    if (page) details.draw(page.copy, snapshot.pages.totalPages > 1 ? page.offset : undefined);
  };
  const buildPager = (snapshot: RestoreReview) => {
    if (snapshot.pages.totalPages <= 1) return;
    const previous = document.createElement('button');
    previous.type = 'button';
    previous.textContent = 'Previous page';
    const next = document.createElement('button');
    next.type = 'button';
    next.textContent = 'Next page';
    for (const button of [previous, next]) button.setAttribute('aria-controls',
      'manual-planner-restore-deadlines manual-planner-restore-blocks');
    const position = document.createElement('span');
    position.tabIndex = -1;
    position.setAttribute('role', 'status');
    const update = () => {
      previous.disabled = snapshot.index === 0;
      next.disabled = snapshot.index === snapshot.pages.totalPages - 1;
      position.textContent = `Page ${snapshot.index + 1} of ${snapshot.pages.totalPages}.`;
    };
    const change = (event: MouseEvent, button: HTMLButtonElement, step: number) => {
      if (!event.isTrusted || reviewed !== snapshot || sending || panel.hidden || review.hidden ||
          !button.isConnected || !pageTools.contains(button) || button.closest('[hidden], [inert]') ||
          document.visibilityState !== 'visible' || button.disabled) return;
      const handoff = document.activeElement === button;
      snapshot.index += step;
      drawPage(snapshot);
      update();
      if (handoff && button.disabled) position.focus();
    };
    previous.addEventListener('click', event => change(event, previous, -1));
    next.addEventListener('click', event => change(event, next, 1));
    pageTools.replaceChildren(previous, next, position);
    pageTools.className = 'draft-controls';
    pageTools.hidden = false;
    update();
  };
  let destinationCheck: symbol | null = null;
  const clearCheck = () => {
    destinationCheck = null;
    check.removeAttribute('aria-disabled');
    checkStatus.textContent = '';
  };
  links.addEventListener('click', event => {
    const link = event.target instanceof Element ? event.target.closest('a') : null;
    if (panel.hidden || links.hidden || !link || link.hidden) event.preventDefault();
  });
  const clear = () => {
    generation++;
    links.hidden = deadlinesLink.hidden = blocksLink.hidden = hoursLink.hidden = true;
    reviewed = undefined;
    clearCheck();
    sending = false;
    chooser.disabled = false;
    chooser.value = '';
    review.hidden = true;
    pageTools.hidden = true;
    pageTools.className = '';
    pageTools.replaceChildren();
    details.clear();
    status.textContent = '';
  };

  chooser.addEventListener('change', async () => {
    const file = chooser.files?.[0];
    if (sending) return;
    clear();
    if (!file || panel.hidden) return;
    const attempt = generation;
    status.textContent = 'Reading the selected copy on this browser…';
    try {
      if (file.size > MAX_MANUAL_PLANNER_COPY_BYTES) throw new Error('Invalid restore file');
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (attempt !== generation || panel.hidden) return;
      const pages = openManualPlannerRestoreReview(bytes);
      const first = pages.page(0);
      if (!first) throw new Error('Invalid restore review');
      const { copy } = first;
      if (!copy.deadlineCount && !copy.blockCount && !copy.preferredStudyHours && !copy.savedSubjectNames?.length) {
        status.textContent = 'This copy contains no saved manual planner records to restore.';
        return;
      }
      reviewed = { bytes, copy, pages, index: 0 };
      drawPage(reviewed);
      buildPager(reviewed);
      review.hidden = false;
      status.textContent = `Review: ${copy.deadlineCount} deadline(s), ${copy.blockCount} study block(s), and ` +
        (copy.preferredStudyHours ? 'saved preferred hours. ' : 'no saved preferred hours. ') +
        (copy.savedSubjectNames ? `Separately saved subject names: ${copy.savedSubjectNames.length}. ` : '') +
        'Nothing is restored unless you confirm.';
      if (document.activeElement === chooser) cancel.focus();
    } catch {
      if (attempt === generation && !panel.hidden) {
        status.textContent = 'Could not verify this copy. Choose an original, unedited export of 512 KiB or less.';
      }
    }
  });
  check.addEventListener('click', async () => {
    if (!reviewed || review.hidden || panel.hidden || sending || destinationCheck ||
        document.visibilityState !== 'visible') return;
    const token = Symbol();
    destinationCheck = token;
    check.setAttribute('aria-disabled', 'true');
    checkStatus.textContent = 'Checking this browser planner…';
    const result = await checkDestination(reviewed.copy.savedSubjectNames !== undefined);
    if (destinationCheck !== token || review.hidden || panel.hidden || sending) return;
    clearCheck();
    if (document.visibilityState !== 'visible') return;
    if (!result) {
      checkStatus.textContent = 'Could not check browser planner storage. Nothing was restored.';
      return;
    }
    const time = document.createElement('time');
    time.dateTime = new Date(result.checkedAt).toISOString();
    time.textContent = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(result.checkedAt);
    const summary = result.kind === 'occupied' ?
      'Found saved planner entries (an empty saved list still counts). Restore will not overwrite them.' :
      'Found no saved planner entries at this check.';
    checkStatus.append('Checked ', time, '. ', summary);
  });
  cancel.addEventListener('click', () => {
    if (review.hidden || panel.hidden || sending) return;
    const moveFocus = document.activeElement === cancel;
    clear();
    status.textContent = 'Restore canceled. Nothing was saved.';
    if (moveFocus) chooser.focus();
  });
  confirm.addEventListener('click', async () => {
    if (!reviewed || review.hidden || panel.hidden || sending) return;
    const snapshot = reviewed;
    const attempt = generation;
    const handoff = document.activeElement === confirm;
    sending = true;
    clearCheck();
    chooser.disabled = true;
    review.hidden = true;
    details.clear();
    status.textContent = 'Checking that this browser planner is empty…';
    if (handoff) status.focus();
    const outcome = await restore(snapshot.bytes, snapshot.copy.savedSubjectNames !== undefined);
    if (panel.hidden || attempt !== generation) return;
    if (outcome === 'blocked') {
      sending = false;
      chooser.disabled = false;
      drawPage(snapshot);
      review.hidden = false;
      status.textContent = 'Finish or cancel open planner edits, or wait for pending work, then confirm again. Nothing was restored.';
      if (document.activeElement === status) cancel.focus();
      return;
    }
    clear();
    if (outcome === 'restored') {
      status.textContent = snapshot.copy.savedSubjectNames?.length ?
        'Reviewed manual planner copy restored in this browser only. Open Saved subject names in Subjects to use the restored names.' :
        'Reviewed manual planner copy restored in this browser only.';
      deadlinesLink.hidden = !snapshot.copy.deadlineCount;
      blocksLink.hidden = !snapshot.copy.blockCount;
      hoursLink.hidden = !snapshot.copy.preferredStudyHours;
      links.hidden = deadlinesLink.hidden && blocksLink.hidden && hoursLink.hidden;
    } else if (outcome === 'occupied') status.textContent = 'This browser planner already has saved data. Nothing was restored.';
    else if (outcome === 'failed') status.textContent = 'Could not finish local restore. Nothing was restored.';
    else status.textContent = 'The restore review is no longer current. Nothing was restored.';
  });
  window.addEventListener('pagehide', clear);
  return clear;
}

export function wirePlanner(prepareFocusDuration: (minutes: number) => boolean) {
  const panel = document.getElementById('planner');
  const form = document.querySelector<HTMLFormElement>('#draft-form');
  const fieldset = form?.querySelector('fieldset');
  const due = form?.querySelector<HTMLInputElement>('[name=due]');
  const titleInput = form?.querySelector<HTMLInputElement>('[name=title]');
  const subjectInput = form?.querySelector<HTMLInputElement>('[name=subject]');
  const editForm = document.querySelector<HTMLFormElement>('#draft-edit-form');
  const editFields = editForm?.querySelector('fieldset');
  const editTitle = editForm?.querySelector<HTMLInputElement>('[name=title]');
  const editSubject = editForm?.querySelector<HTMLInputElement>('[name=subject]');
  const editDue = editForm?.querySelector<HTMLInputElement>('[name=due]');
  const saveEdit = editForm?.querySelector<HTMLButtonElement>('#draft-edit-save');
  const reviewEdit = editForm?.querySelector<HTMLButtonElement>('#draft-edit-review');
  const editReviewSummary = editForm?.querySelector<HTMLElement>('#draft-edit-review-summary');
  const cancelEdit = editForm?.querySelector<HTMLButtonElement>('#draft-edit-cancel');
  const snoozeForm = document.querySelector<HTMLFormElement>('#draft-snooze-form');
  const snoozeFields = snoozeForm?.querySelector('fieldset');
  const snoozeTitle = snoozeForm?.querySelector<HTMLElement>('#draft-snooze-title');
  const snoozeDate = snoozeForm?.querySelector<HTMLInputElement>('[name=until]');
  const saveSnooze = snoozeForm?.querySelector<HTMLButtonElement>('#draft-snooze-save');
  const reviewSnooze = snoozeForm?.querySelector<HTMLButtonElement>('#draft-snooze-review');
  const snoozeReviewSummary = snoozeForm?.querySelector<HTMLElement>('#draft-snooze-review-summary');
  const cancelSnooze = snoozeForm?.querySelector<HTMLButtonElement>('#draft-snooze-cancel');
  const filter = document.querySelector<HTMLSelectElement>('#draft-subject-filter');
  const search = document.querySelector<HTMLInputElement>('#draft-search');
  const clearSearch = document.querySelector<HTMLButtonElement>('#draft-search-clear');
  const searchStatus = document.getElementById('draft-search-status');
  const renameForm = document.querySelector<HTMLFormElement>('#subject-rename-form');
  const renameFields = renameForm?.querySelector('fieldset');
  const renameName = renameForm?.querySelector<HTMLInputElement>('#subject-rename-name');
  const renameReviewPanel = document.getElementById('subject-rename-review');
  const renameScope = document.getElementById('subject-rename-scope');
  const renameItems = document.getElementById('subject-rename-items');
  const renameCancel = document.querySelector<HTMLButtonElement>('#subject-rename-cancel');
  const renameConfirm = document.querySelector<HTMLButtonElement>('#subject-rename-confirm');
  const status = document.getElementById('draft-status');
  const retry = document.querySelector<HTMLButtonElement>('#draft-retry-storage');
  const draftCapacity = document.getElementById('draft-capacity');
  const blockCapacity = document.getElementById('study-block-capacity');
  const content = document.getElementById('draft-groups');
  const cleanupTrigger = document.querySelector<HTMLButtonElement>('#draft-cleanup-review');
  const cleanup = document.getElementById('draft-cleanup');
  const cleanupScope = document.getElementById('draft-cleanup-scope');
  const cleanupItems = document.getElementById('draft-cleanup-items');
  const cleanupCancel = document.querySelector<HTMLButtonElement>('#draft-cleanup-cancel');
  const cleanupConfirm = document.querySelector<HTMLButtonElement>('#draft-cleanup-confirm');
  if (!panel || !form || !fieldset || !due || !titleInput || !subjectInput ||
    !editForm || !editFields || !editTitle || !editSubject ||
    !editDue || !saveEdit || !reviewEdit || !editReviewSummary || !cancelEdit ||
    !snoozeForm || !snoozeFields || !snoozeTitle || !snoozeDate || !cancelSnooze ||
    !saveSnooze || !reviewSnooze || !snoozeReviewSummary ||
    !filter || !search || !clearSearch || !searchStatus ||
    !renameForm || !renameFields || !renameName || !renameReviewPanel || !renameScope || !renameItems ||
    !renameCancel || !renameConfirm || !status || !retry || !draftCapacity || !blockCapacity || !content ||
    !cleanupTrigger || !cleanup || !cleanupScope || !cleanupItems || !cleanupCancel || !cleanupConfirm) {
    return {
      show: (_visible: boolean) => {},
      prepareCalendarDeadline: (): 'unavailable' => 'unavailable',
      previewCanvasDeadline: (): CanvasStudyPreview => ({ kind: 'unavailable' }),
      previewCanvasWeek: (): CanvasWeekPreview => ({ kind: 'unavailable' }),
      prepareCanvasStudyBlock: (): 'unavailable' => 'unavailable',
      avoidCalendarEvent: (_interval: TemporaryCalendarConflict) => false,
      avoidWeeklyCalendarEvent: (_exclusion: ReviewedCalendarExclusion) => false,
      clearCalendarConflict: () => {},
      showSavedFileDeadlineCounts: (_scope: SavedFileDeadlineScope) => {},
    };
  }

  const deadlineUndo = document.createElement('div');
  const deadlineUndoDetails = document.createElement('p');
  deadlineUndoDetails.id = 'draft-undo-removal-details';
  const restoreDeadline = document.createElement('button');
  restoreDeadline.type = 'button';
  restoreDeadline.textContent = 'Restore removed deadline';
  restoreDeadline.setAttribute('aria-describedby', deadlineUndoDetails.id);
  deadlineUndo.append(deadlineUndoDetails, restoreDeadline);
  status.after(deadlineUndo);
  let removedDeadline: DraftTask | null = null;
  let deadlineUndoEpoch = 0;
  const clearDeadlineUndo = () => {
    deadlineUndoEpoch++;
    removedDeadline = null;
    deadlineUndo.hidden = true;
    deadlineUndoDetails.textContent = '';
    restoreDeadline.disabled = true;
  };
  clearDeadlineUndo();
  window.addEventListener('pagehide', clearDeadlineUndo);

  const resetFilters = document.createElement('button');
  resetFilters.type = 'button';
  resetFilters.id = 'draft-filters-reset';
  resetFilters.textContent = 'Reset deadline filters';
  resetFilters.setAttribute('aria-controls', content.id);
  resetFilters.disabled = true;
  const dueTodayFilter = document.createElement('button');
  dueTodayFilter.type = 'button';
  dueTodayFilter.id = 'draft-due-today-only';
  dueTodayFilter.textContent = 'Due today only';
  dueTodayFilter.setAttribute('aria-controls', content.id);
  dueTodayFilter.setAttribute('aria-pressed', 'false');
  dueTodayFilter.disabled = true;
  clearSearch.after(resetFilters, dueTodayFilter);

  const queueSummary = panel.querySelector<HTMLElement>('#study-queue-summary');
  const queuePlaceholder = queueSummary?.textContent ?? '';
  const railProgress = document.getElementById('desk-study-progress');
  const railMeter = document.querySelector<HTMLProgressElement>('#desk-study-meter');
  const railCompletion = document.getElementById('desk-study-completion');
  const drawRailProgress = (counts: { total: number; completed: number } | null) => {
    if (!railProgress || !railMeter || !railCompletion) return;
    const total = counts?.total ?? 0;
    if (counts && total > 0) {
      railMeter.max = total;
      railMeter.value = counts.completed;
    } else {
      railMeter.removeAttribute('value');
      railMeter.removeAttribute('max');
    }
    railMeter.hidden = total === 0;
    railCompletion.textContent = !counts ? '' : total === 0 ? 'No saved manual deadlines.' :
      `${counts.completed} of ${total} completed`;
    railProgress.hidden = counts === null;
  };
  const showManualCopy = wireManualPlannerCopy(panel);
  // The selected option, not its opaque DOM value, distinguishes the
  // unassigned scope (null) from All ('') and real stored subject strings.
  const subjectScope = (): string | null | undefined => {
    const selected = filter.selectedOptions[0];
    return selected?.hasAttribute('data-unassigned') ? null : selected?.value;
  };
  const prepareSubjectDraft = (subject: string, current: boolean) => {
    if (panel.hidden || document.visibilityState !== 'visible' || !store || opening || busy ||
        !agendaTasksReady || fieldset.disabled || !current) {
      return 'The manual deadline form or subject is not available in this tab.';
    }
    if (editing || snoozing !== null || cleanupReview || renameReview || content.inert || renameName.value !== '' ||
        titleInput.value !== '' || subjectInput.value !== '' || due.value !== defaultDraftDay || due.validity.badInput) {
      return 'Finish or clear the open planner draft or review before starting a new deadline here.';
    }
    subjectInput.value = subject;
    status.textContent = 'Subject filled in. Enter a title and review the due date. Use Add draft to save.';
    titleInput.focus();
    return '';
  };
  const subjectShelf = wireSubjectShelf(panel, () => !opening && agendaTasksReady ? store : null,
    subject => prepareSubjectDraft(subject, true), () => tasks.map(task => task.subject));
  const subjectsSummary = wireSubjectsSummary(panel, subject => {
    if (panel.hidden || document.visibilityState !== 'visible') return '';
    if (!store || opening || busy || !agendaTasksReady || filter.disabled || subjectScope() !== drawnSubjectScope) {
      return 'The manual deadline list is not ready in this tab.';
    }
    if (editing || snoozing !== null || cleanupReview || renameReview || content.inert || renameName.value !== '') {
      return 'Finish or cancel the open planner draft or review before opening a subject.';
    }
    const option = [...filter.options].find(option => subject === null ? option.hasAttribute('data-unassigned') :
      !option.hasAttribute('data-unassigned') && option.value === subject);
    if (!option || !tasks.some(task => task.subject === (subject ?? ''))) {
      return 'This subject is no longer available in the loaded deadline list.';
    }
    if (!option.selected) {
      option.selected = true;
      filter.dispatchEvent(new Event('change'));
    }
    filter.focus();
    return '';
  }, () => {
    if (panel.hidden || !agendaTasksReady || !store || opening || busy || fieldset.disabled || tasks.length !== 0) return;
    titleInput.focus();
  }, subject => prepareSubjectDraft(subject, tasks.some(task => task.subject === subject)), (reviewed, day) => {
    if (panel.hidden || document.visibilityState !== 'visible') return '';
    const today = localDay(new Date());
    if (day !== today) return 'The local date changed. Find the deadline from the current manual list instead.';
    if (renameName.value !== '') return 'Finish or clear the subject name draft before finding a deadline.';
    const current = summarizeManualSubjects(tasks, today).find(group => group.subject === (reviewed.subject || null))?.earliestTask;
    if (!current || current.id !== reviewed.id || current.title !== reviewed.title || current.dueDate !== reviewed.dueDate) {
      return 'The earliest deadline for this subject changed. Use the current manual list.';
    }
    return findDisplayedDeadline(current);
  }, {
    has: (subject, day) => manualWeek?.hasSubject(subject, day) ?? false,
    open: (subject, day) => {
      if (!store || opening || busy || !agendaTasksReady || panel.hidden) return 'The weekly planner is not ready in this tab.';
      return manualWeek?.openSubject(subject, day) ?? 'The weekly planner is not ready in this tab.';
    },
  });
  const slot = wireStudySlot(panel, proposal => studyBlocks?.prepare(proposal) ?? 'unavailable');
  const prepareCanvasStudyBlock: PrepareCanvasStudyBlock = (proposal, title) => {
    if (panel.hidden || opening || busy || !store || !studyBlocks?.restoreReady()) return 'unavailable';
    if (!title.trim() || title.length > 160 || /\p{Cc}/u.test(title)) return 'unavailable';
    return studyBlocks.dirty() ? 'dirty' : studyBlocks.prepare(proposal, title);
  };
  const prep = wireDeadlinePrepPlan(panel, (proposal, deadlineTitle) => {
    if (opening || busy || !studyBlocks?.restoreReady()) return 'unavailable';
    return studyBlocks.dirty() ? 'dirty' : studyBlocks.prepare(proposal, deadlineTitle);
  });
  const plannerActivity = wireManualPlannerActivity();
  const manualWeek = wireManualStudyWeek(panel, async (review, mayWrite) => {
    if (panel.hidden || !mayWrite()) return 'stale';
    if (!store || opening || busy || !agendaTasksReady || fieldset.disabled || !studyHours?.restoreReady() ||
      !studyBlocks?.restoreReady() || editing || snoozing !== null || cleanupReview || renameReview ||
      titleInput.value !== '' || subjectInput.value !== '' || due.value !== defaultDraftDay || due.validity.badInput ||
      studyHours.dirty() || studyBlocks.dirty()) return 'blocked';
    const attempt = session;
    const recordAcknowledgment = plannerActivity.begin('add-week');
    busy = true;
    fieldset.disabled = true;
    studyHours.lockRestore(true);
    studyBlocks.lockRestore(true);
    updateCleanupControls();
    try {
      const result = await store.saveStudyWeek(review, () => attempt === session && !panel.hidden && mayWrite() &&
        titleInput.value === '' && subjectInput.value === '' && due.value === defaultDraftDay && !due.validity.badInput &&
        !studyHours.dirty() && !studyBlocks.dirty());
      if (attempt !== session || panel.hidden) return 'stale';
      if (result.kind === 'added') {
        studyBlocks.acceptSavedBlocks(result.blocks);
        recordAcknowledgment();
      }
      return result.kind;
    } catch { return attempt === session ? 'failed' : 'stale'; }
    finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = false;
        studyHours.lockRestore(false);
        studyBlocks.lockRestore(false);
        updateCleanupControls();
      }
    }
  }, block => {
    if (opening || busy || !studyBlocks) return 'Finish what you are doing in the manual planner before finding a block.';
    return studyBlocks.findAcknowledged(block);
  }, sessions => {
    const prepared = prepareStudyWeekCalendar(sessions, new Date());
    const timeZone = prepared?.times[0]?.timeZone;
    if (!prepared || !timeZone) return null;
    return { file: prepared.file, timeZone, isCurrent: () => sessions.every((session, index) => {
      const current = studyBlockCalendarTimes(session);
      const previous = prepared.times[index];
      return current !== null && previous !== undefined && current.timeZone === previous.timeZone &&
        current.start === previous.start && current.end === previous.end;
    }) };
  });
  const findDisplayedBlock = (block: StudyBlock) => {
    if (opening || busy || !studyBlocks) return 'Finish what you are doing in the manual planner before finding a block.';
    return studyBlocks.findDisplayed(block);
  };
  const agenda = wireWeeklyAgenda(panel, draft => findDisplayedDeadline(draft), date => {
    if (opening || busy || !studyBlocks) return 'The manual study block form is unavailable. Nothing was changed.';
    return studyBlocks.prepareDay(date);
  }, findDisplayedBlock, date => {
    if (opening || busy || !slot) return 'The study slot search is unavailable. Nothing was changed.';
    return slot.prepareDay(date);
  });
  const currentNextBlock = (block: StudyBlock, day: string, timing: NextBlockTiming, now: Date) => {
    const current = agendaBlocks !== null && agendaTasksReady && day === localDay(now)
      ? nextStudyAction(tasks, agendaBlocks, now) : null;
    return current?.kind === 'block' && current.block === block && current.timing === timing;
  };
  const nextAction = wireNextStudyAction(panel, draft => findDisplayedDeadline(draft), (block, day, timing) => {
    if (!currentNextBlock(block, day, timing, new Date())) return 'Refresh the suggestion before finding this study block.';
    return findDisplayedBlock(block);
  }, (task, day) => {
    const now = new Date();
    const current = agendaBlocks !== null && agendaTasksReady && day === localDay(now)
      ? nextStudyAction(tasks, agendaBlocks, now) : null;
    if (current?.kind !== 'deadline' || current.task !== task || current.timing !== 'upcoming') {
      return 'Refresh the suggestion before planning prep sessions.';
    }
    if (opening || busy || !store || !prep) return 'The prep form is not ready in this tab.';
    return prep.openDeadline(task);
  }, (block, day) => {
    const now = new Date();
    if (!currentNextBlock(block, day, 'active', now)) return 'Refresh the suggestion before using time left.';
    if (opening || busy || !store) return 'The manual planner is not ready in this tab.';
    const minutes = remainingBlockFocusMinutes(block, now);
    if (minutes === null) return 'No whole minutes within the Focus timer limit are available now.';
    return prepareFocusDuration(minutes)
      ? `${minutes} whole ${minutes === 1 ? 'minute' : 'minutes'} left when checked. Choose Start in Focus timer when ready.`
      : 'Focus timer is not ready. Finish or reset the existing session first.';
  });
  const updateDeadlineCalendar = wireManualDeadlineCalendar(panel);
  let tasks: DraftTask[] = [];
  let agendaTasksReady = false;
  let agendaBlocks: StudyBlock[] | null = null;
  let agendaHours: AgendaHours = 'reading';
  let canvasBlocksReady = false;
  const notifyStudyInputs = () => document.dispatchEvent(new Event('symind-local-study-inputs'));
  const setCapacity = (element: HTMLElement, text: string) => {
    if (element.textContent !== text) element.textContent = text;
  };
  const drawNextAction = (now = new Date()) => {
    if (!panel.hidden && nextAction && agendaTasksReady && agendaBlocks !== null) {
      nextAction.draw(nextStudyAction(tasks, agendaBlocks, now), now);
    }
  };
  nextAction?.refresh.addEventListener('click', () => drawNextAction());
  const drawWeek = (now = new Date()) => {
    if (!panel.hidden && agendaTasksReady && agendaBlocks !== null) {
      agenda?.draw(manualAgendaForWeek(tasks, agendaBlocks, now), agendaHours, now);
    }
  };
  const drawAgenda = (now = new Date()) => {
    drawWeek(now);
    drawNextAction(now);
  };
  agenda?.refresh.addEventListener('click', event => {
    if (!event.isTrusted || panel.hidden || agenda.refresh.disabled || document.visibilityState !== 'visible') return;
    drawWeek();
    if (agendaHours && typeof agendaHours === 'object') {
      prep?.refresh();
      manualWeek?.refresh();
      studyBlocks?.refreshDateView();
    }
  });
  const studyHours = wireStudyHours(panel, value => {
    agendaHours = value;
    notifyStudyInputs();
    slot?.setHours(value);
    prep?.setHours(value);
    manualWeek?.setHours(value);
    drawWeek();
  }, () => {
    agendaHours = 'unavailable';
    notifyStudyInputs();
    slot?.unavailable();
    prep?.unavailable();
    manualWeek?.unavailable();
    drawWeek();
  });
  const studyBlocks = wireStudyBlocks(panel, blocks => {
    agendaBlocks = blocks;
    canvasBlocksReady = true;
    notifyStudyInputs();
    const full = blocks.length >= MAX_STUDY_BLOCKS ? ' Remove a block to make room.' : '';
    setCapacity(blockCapacity, `Manual study blocks in this browser: ${blocks.length} of ${MAX_STUDY_BLOCKS} saved. Last loaded count.${full}`);
    slot?.setBlocks(blocks);
    prep?.setBlocks(blocks);
    manualWeek?.setBlocks(blocks);
    drawAgenda();
  }, () => {
    canvasBlocksReady = false;
    notifyStudyInputs();
    setCapacity(blockCapacity, 'Manual study block count unavailable.');
    agenda?.unavailable();
    nextAction?.clear('Your local plan could not be read.');
    slot?.unavailable();
    prep?.unavailable();
    manualWeek?.unavailable();
  }, prepareFocusDuration, kind => plannerActivity.begin(`block-${kind}`));
  let session = 0;
  let busy = false;
  let drawnDay = '';
  let defaultDraftDay = '';
  let opening = false;
  let store: PlannerStore | null = null;
  let editing: DraftTask | null = null;
  let editReviewState: 'ready' | 'needed' | 'reading' | 'unavailable' = 'ready';
  let snoozing: DraftTask | null = null;
  let snoozeReviewState: 'ready' | 'needed' | 'reading' | 'unavailable' = 'ready';
  let cleanupReview: { subject: string; tasks: DraftTask[] } | null = null;
  let renameReview: ReviewedSubjectRename | null = null;
  let appliedQuery: string | null = '';
  let dueTodayOnly = false;
  let drawnManualDay = '';
  let dueTodayWake: number | undefined;
  let dueTodayWakeDeferred = false;
  // `null` is invalid, rather than a blank query that would show all rows.
  const searchActive = () => appliedQuery !== '' || search.value.trim() !== '';
  const bulkBlockedByView = () => dueTodayOnly || searchActive();
  const matchesToday = (task: DraftTask, today: string) => task.dueDate === today &&
    !task.completed && !(task.snoozedUntil && task.snoozedUntil > today);
  const dueTodayDraftMessage = 'Turn off Due today only to finish the open deadline draft.';
  const dueTodayDraftHidden = () => {
    const id = editing?.id ?? snoozing?.id ?? null;
    if (!dueTodayOnly || id === null) return false;
    const today = localDay(new Date());
    return !tasks.some(task => task.id === id && matchesToday(task, today));
  };
  let drawnSubjectScope: string | null | undefined = '';
  const inSubjectScope = (task: DraftTask, scope: string | null | undefined) =>
    scope !== undefined && (scope === '' || task.subject === (scope ?? ''));
  const deadlineInCurrentScope = (id: string) => {
    const scope = subjectScope();
    if (scope !== drawnSubjectScope) return false;
    const task = tasks.find(task => task.id === id);
    if (!task || !inSubjectScope(task, scope)) return false;
    if (dueTodayOnly && !matchesToday(task, localDay(new Date()))) return false;
    if (!searchActive()) return true;
    const query = appliedQuery;
    return Boolean(query && query === plannerSearchQuery(search.value) && matchesDeadline(task, query));
  };
  // Keep bulk actions unavailable whenever the rendered list is narrowed
  // to unassigned deadlines, including a selection changed before redraw.
  const bulkSubject = () => {
    const scope = subjectScope();
    return scope === drawnSubjectScope && scope !== null ? scope : undefined;
  };
  const findDisplayedDeadline = (draft: DraftTask): string => {
    if (panel.hidden || document.visibilityState !== 'visible') return '';
    if (!store || !agendaTasksReady || !tasks.includes(draft)) return 'This manual deadline is no longer available in this tab.';
    if (busy || editing || snoozing || cleanupReview || renameReview || content.inert) {
      return 'Finish what you are doing in the manual planner before finding a deadline.';
    }
    refreshDueTodayView();
    if (!deadlineInCurrentScope(draft.id)) return 'This deadline is hidden by your manual planner filters or search.';
    const row = [...content.querySelectorAll<HTMLElement>('[data-deadline-row]')]
      .find(element => element.dataset.deadlineRow === draft.id);
    if (!row) return 'This manual deadline is no longer visible in this tab.';
    row.focus();
    return '';
  };
  const rowCanAct = (button: HTMLButtonElement, id: string) =>
    !busy && !panel.hidden && !content.inert && content.contains(button) &&
    !refreshDueTodayView() && deadlineInCurrentScope(id);
  const updateCleanupControls = () => {
    const subject = bulkSubject();
    const reviewing = cleanupReview !== null || renameReview !== null;
    const unavailable = panel.hidden || !store || !agendaTasksReady || busy || editing !== null || snoozing !== null;
    const narrowed = bulkBlockedByView();
    restoreDeadline.disabled = unavailable || reviewing || deadlineUndo.hidden;
    cleanupTrigger.disabled = unavailable || reviewing || narrowed || subject === undefined ||
      !tasks.some(task => task.completed && inSubjectScope(task, subject));
    cleanup.hidden = cleanupReview === null;
    renameForm.hidden = panel.hidden || renameReview !== null || !subject || !tasks.some(task => task.subject === subject);
    renameFields.disabled = unavailable || reviewing || narrowed;
    search.disabled = unavailable || reviewing;
    clearSearch.disabled = search.disabled || search.value === '';
    // A draft that crossed midnight stays open. Let the owner release the view
    // without bypassing the normal subject, search, revision or write guards.
    const mayReleaseDraft = !panel.hidden && store && agendaTasksReady && !busy && !reviewing && dueTodayDraftHidden();
    dueTodayFilter.disabled = search.disabled && !mayReleaseDraft;
    dueTodayFilter.setAttribute('aria-pressed', String(dueTodayOnly));
    resetFilters.disabled = search.disabled || filter.disabled || (!dueTodayOnly && subject === '' && search.value === '');
    renameReviewPanel.hidden = renameReview === null;
    content.inert = reviewing;
    // Existing write-finally paths arrive here after restoring their controls.
    if (!busy && dueTodayWakeDeferred) {
      dueTodayWakeDeferred = false;
      if (!refreshDueTodayView()) scheduleDueTodayWake();
    }
  };
  const clearSubjectRename = (resetName: boolean) => {
    const wasOpen = renameReview !== null;
    renameReview = null;
    renameScope.textContent = '';
    renameItems.replaceChildren();
    if (resetName) renameForm.reset();
    if (wasOpen && !panel.hidden && store && !busy) fieldset.disabled = false;
    updateCleanupControls();
  };
  const clearCleanup = () => {
    const wasOpen = cleanupReview !== null;
    cleanupReview = null;
    cleanupScope.textContent = '';
    cleanupItems.replaceChildren();
    if (wasOpen && !panel.hidden && store && !busy) fieldset.disabled = false;
    updateCleanupControls();
  };
  const setSnoozeReviewState = (state: typeof snoozeReviewState) => {
    snoozeReviewState = state;
    reviewSnooze.hidden = state !== 'needed' && state !== 'reading';
    reviewSnooze.disabled = state !== 'needed';
    saveSnooze.disabled = state !== 'ready';
    snoozeDate.readOnly = state === 'unavailable';
    if (state === 'needed') {
      snoozeReviewSummary.hidden = true;
      snoozeReviewSummary.textContent = '';
    }
  };
  const clearSnooze = () => {
    snoozing = null;
    setSnoozeReviewState('ready');
    snoozeReviewSummary.hidden = true;
    snoozeReviewSummary.textContent = '';
    snoozeForm.hidden = true;
    snoozeFields.disabled = true;
    snoozeForm.reset();
    snoozeDate.removeAttribute('min');
    snoozeTitle.textContent = '';
    updateCleanupControls();
  };
  const focusSnoozeButton = (id: string) => {
    const button = [...content.querySelectorAll<HTMLButtonElement>('button[data-snooze-draft]')]
      .find(candidate => candidate.dataset.snoozeDraft === id);
    (button ?? filter).focus();
  };
  const openSnooze = (task: DraftTask) => {
    if (busy || !store || panel.hidden || cleanupReview || renameReview || task.completed) return;
    if (editing) {
      status.textContent = 'Save or cancel the open edit before choosing a snooze date.';
      editTitle.focus();
      return;
    }
    if (snoozing !== null) {
      if (snoozing.id !== task.id) status.textContent = 'Save or cancel the open snooze date first.';
      snoozeDate.focus();
      return;
    }
    const tomorrow = localDay(new Date(), 1);
    snoozing = { ...task };
    snoozeTitle.textContent = task.title;
    snoozeDate.min = tomorrow;
    snoozeDate.value = task.snoozedUntil && task.snoozedUntil >= tomorrow ? task.snoozedUntil : tomorrow;
    snoozeForm.hidden = false;
    snoozeFields.disabled = false;
    status.textContent = '';
    updateCleanupControls();
    snoozeDate.focus();
  };
  const setEditReviewState = (state: typeof editReviewState) => {
    editReviewState = state;
    reviewEdit.hidden = state !== 'needed' && state !== 'reading';
    reviewEdit.disabled = state !== 'needed';
    saveEdit.disabled = state !== 'ready';
    editReviewSummary.textContent = '';
    editReviewSummary.hidden = true;
  };
  const clearEdit = () => {
    editing = null;
    setEditReviewState('ready');
    editForm.hidden = true;
    editFields.disabled = true;
    editForm.reset();
    updateCleanupControls();
  };
  const focusEditButton = (id: string) => {
    const button = [...content.querySelectorAll<HTMLButtonElement>('button[data-edit-draft]')]
      .find(candidate => candidate.dataset.editDraft === id);
    (button ?? filter).focus();
  };
  const openEdit = (task: DraftTask) => {
    if (busy || !store || panel.hidden || cleanupReview || renameReview) return;
    if (snoozing !== null) {
      status.textContent = 'Save or cancel the open snooze date before editing a deadline.';
      snoozeDate.focus();
      return;
    }
    if (editing) {
      if (editing.id !== task.id) status.textContent = 'Save or cancel the open edit before editing another deadline.';
      editTitle.focus();
      return;
    }
    editing = task;
    setEditReviewState('ready');
    editTitle.value = task.title;
    editSubject.value = task.subject;
    editDue.value = task.dueDate;
    editForm.hidden = false;
    editFields.disabled = false;
    status.textContent = '';
    updateCleanupControls();
    editTitle.focus();
  };

  const draw = (preserveFilter = false, subject = subjectScope()) => {
    const now = new Date();
    const today = localDay(now);
    drawnDay = today;
    drawAgenda(now);
    if (agendaTasksReady) {
      if (!panel.hidden) {
        const open = tasks.reduce((count, task) => count + Number(task.completed === false), 0);
        if (queueSummary) setCapacity(queueSummary, open === 0 ? 'No unfinished manual deadlines loaded in this tab.' :
          `${open} unfinished manual deadline${open === 1 ? '' : 's'} loaded in this tab.`);
        drawRailProgress({ completed: tasks.length - open, total: tasks.length });
      }
      updateDeadlineCalendar(tasks);
      prep?.setTasks(tasks);
      manualWeek?.setTasks(tasks);
      const full = tasks.length >= MAX_DRAFTS ? ' Remove a draft to make room.' : '';
      setCapacity(draftCapacity, `Manual deadlines in this browser: ${tasks.length} of ${MAX_DRAFTS} saved, ` +
        `including completed and snoozed. Last loaded count.${full}`);
      subjectsSummary?.draw(summarizeManualSubjects(tasks, today), today);
      subjectShelf?.refreshDeadlineNames();
    }
    const subjectNames = new Set(tasks.map(task => task.subject).filter(Boolean));
    if (preserveFilter && subject) subjectNames.add(subject);
    const subjects = [...subjectNames].sort((a, b) => a.localeCompare(b));
    let unassignedValue = '__unassigned__';
    while (subjectNames.has(unassignedValue)) unassignedValue += '_';
    const unassigned = new Option('Unassigned deadlines only', unassignedValue);
    unassigned.setAttribute('data-unassigned', '');
    filter.replaceChildren(new Option('All subjects', ''), unassigned, ...subjects.map(name => new Option(name, name)));
    if (subject === null) unassigned.selected = true;
    else filter.value = subject && subjectNames.has(subject) ? subject : '';
    drawManualRows(today);
  };

  const cancelDueTodayWake = () => {
    if (dueTodayWake !== undefined) window.clearTimeout(dueTodayWake);
    dueTodayWake = undefined;
    dueTodayWakeDeferred = false;
  };
  const canRefreshDueToday = () => dueTodayOnly && !panel.hidden && !!store && agendaTasksReady &&
    document.visibilityState === 'visible';
  const refreshDueTodayView = () => {
    if (!canRefreshDueToday() || busy) return false;
    const today = localDay(new Date());
    if (today === drawnManualDay) return false;
    const heldRowFocus = content.contains(document.activeElement);
    drawManualRows(today);
    if (heldRowFocus && !dueTodayFilter.disabled) dueTodayFilter.focus();
    if (dueTodayDraftHidden()) status.textContent = dueTodayDraftMessage;
    return true;
  };
  const scheduleDueTodayWake = () => {
    cancelDueTodayWake();
    if (!canRefreshDueToday()) return;
    if (busy) {
      dueTodayWakeDeferred = true;
      return;
    }
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    // Calendar midnight is not always 24 hours away (e.g. a DST change).
    dueTodayWake = window.setTimeout(function wakeDueToday() {
      dueTodayWake = undefined;
      if (!refreshDueTodayView()) scheduleDueTodayWake();
    }, Math.max(1, midnight.getTime() - now.getTime()));
  };
  const drawManualRows = (today: string) => {
    drawnManualDay = today;
    drawnSubjectScope = subjectScope();
    const groups = tasksForView(tasks.filter(task => inSubjectScope(task, drawnSubjectScope) &&
      (!dueTodayOnly || matchesToday(task, today))), today);
    const headings = { due: dueTodayOnly ? 'Due today' : 'Due today or overdue', later: 'Upcoming',
      snoozed: 'Snoozed', completed: 'Completed' };
    const nodes = document.createDocumentFragment();
    const query = appliedQuery;
    let total = 0;
    let shown = 0;
    for (const key of ['due', 'later', 'snoozed', 'completed'] as const) {
      const group = groups[key];
      total += group.length;
      const visible = query === '' ? group : query === null ? [] : group.filter(task => matchesDeadline(task, query));
      shown += visible.length;
      if (!visible.length) continue;
      const heading = document.createElement('h3');
      heading.textContent = headings[key];
      const ul = document.createElement('ul');
      for (const task of visible) {
        const li = document.createElement('li');
        const text = document.createElement('span');
        text.tabIndex = -1;
        text.dataset.deadlineRow = task.id;
        text.textContent = `${task.title} · Due ${task.dueDate}${task.subject ? ` · ${task.subject}` : ''}` +
          (key === 'snoozed' ? ` · Snoozed until ${task.snoozedUntil}` : '');
        const controls = document.createElement('div');
        controls.className = 'draft-controls';
        const control = (label: string, action: DraftChange | ((button: HTMLButtonElement) => DraftAction | null)) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          button.setAttribute('aria-label', `${label}: ${task.title}`);
          button.addEventListener('click', () => {
            if (!rowCanAct(button, task.id)) return;
            const change = typeof action === 'function' ? action(button) : action;
            if (change) void apply(change, button.getAttribute('aria-label') ?? '');
          });
          controls.append(button);
        };
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.textContent = 'Edit';
        edit.setAttribute('aria-label', `Edit: ${task.title}`);
        edit.dataset.editDraft = task.id;
        edit.addEventListener('click', () => {
          if (rowCanAct(edit, task.id)) openEdit(task);
        });
        controls.append(edit);
        if (task.completed) control('Reopen', { kind: 'reopen', id: task.id, reviewed: task });
        else {
          control('Mark done', { kind: 'complete', id: task.id, reviewed: task });
          if (key === 'snoozed') control('Unsnooze', { kind: 'unsnooze', id: task.id, reviewed: task });
          else control('Snooze until tomorrow', () => {
            const now = new Date();
            return { kind: 'snooze', id: task.id, reviewed: task, today: localDay(now), until: localDay(now, 1) };
          });
          const custom = document.createElement('button');
          custom.type = 'button';
          custom.textContent = 'Snooze to date';
          custom.setAttribute('aria-label', `Snooze to date: ${task.title}`);
          custom.dataset.snoozeDraft = task.id;
          custom.addEventListener('click', () => {
            if (rowCanAct(custom, task.id)) openSnooze(task);
          });
          controls.append(custom);
        }
        control('Remove', button => {
          const attempt = session;
          const reviewed = { ...task };
          const mayWrite = () => attempt === session && document.visibilityState === 'visible' &&
            !panel.hidden && !content.inert && content.contains(button) && deadlineInCurrentScope(reviewed.id);
          if (!mayWrite()) return null;
          const state = reviewed.completed ? 'Completed' : 'Not completed';
          const snooze = reviewed.snoozedUntil ? `\nSnooze date: ${reviewed.snoozedUntil}` : '';
          if (!window.confirm(`Remove this draft from this browser?\n\n${reviewed.title}\nDue: ${reviewed.dueDate}\n` +
              `Subject: ${reviewed.subject || 'No subject'}\n${state}${snooze}`) || !mayWrite()) return null;
          return { kind: 'remove', id: reviewed.id, reviewed, mayWrite };
        });
        li.append(text, controls);
        ul.append(li);
      }
      nodes.append(heading, ul);
    }
    if (!nodes.childNodes.length) {
      const empty = document.createElement('p');
      empty.textContent = query !== '' ? 'No manual deadlines match this search.' :
        dueTodayOnly ? 'No manual deadlines are due today in this view.' :
        drawnSubjectScope === null ? 'No unassigned deadlines. Choose All subjects to see other drafts.' :
        drawnSubjectScope ? 'No drafts match this subject. Choose All subjects to see other drafts.' :
        'No drafts yet. Add a deadline to get started.';
      nodes.append(empty);
    }
    content.replaceChildren(nodes);
    const summary = query === null ? 'Use up to 160 characters without control characters.' :
      dueTodayOnly ? `Showing ${shown} of ${total} manual deadlines due today in this subject view.` :
      query ? `Showing ${shown} of ${total} manual deadlines in this subject view.` : '';
    if (searchStatus.textContent !== summary) searchStatus.textContent = summary;
    updateCleanupControls();
    scheduleDueTodayWake();
  };

  search.addEventListener('input', () => {
    if (search.disabled || panel.hidden) return;
    appliedQuery = plannerSearchQuery(search.value);
    drawManualRows(localDay(new Date()));
  });
  clearSearch.addEventListener('click', () => {
    if (clearSearch.disabled || search.disabled || panel.hidden) return;
    search.value = '';
    appliedQuery = '';
    drawManualRows(localDay(new Date()));
    search.focus();
  });

  dueTodayFilter.addEventListener('click', () => {
    if (dueTodayFilter.disabled || panel.hidden || document.visibilityState !== 'visible' ||
      !panel.contains(dueTodayFilter)) return;
    dueTodayOnly = !dueTodayOnly;
    drawManualRows(localDay(new Date()));
    if (!dueTodayOnly && status.textContent === dueTodayDraftMessage) status.textContent = '';
  });
  resetFilters.addEventListener('click', () => {
    if (resetFilters.disabled || search.disabled || filter.disabled || panel.hidden ||
      document.visibilityState !== 'visible' || !panel.contains(resetFilters)) return;
    if (subjectScope() !== '') clearSubjectRename(true);
    filter.value = '';
    search.value = '';
    appliedQuery = '';
    dueTodayOnly = false;
    drawManualRows(localDay(new Date()));
    searchStatus.textContent = 'Deadline filters reset.';
    search.focus();
  });

  renameForm.addEventListener('submit', event => {
    event.preventDefault();
    if (document.visibilityState !== 'visible' || panel.hidden || renameForm.hidden || renameFields.disabled ||
      !store || busy || !agendaTasksReady || editing || snoozing !== null || cleanupReview || renameReview ||
      bulkBlockedByView()) return;
    const from = bulkSubject();
    if (!from) return;
    let to: string;
    try { to = validateSubjectRename(from, renameName.value); }
    catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Choose a valid new subject name.';
      renameName.focus();
      return;
    }
    if (tasks.some(task => task.subject === to)) {
      status.textContent = 'That subject already exists. Nothing was renamed; merging is not supported.';
      renameName.focus();
      return;
    }
    const reviewed = tasks.filter(task => task.subject === from).map(task => ({ ...task }));
    if (reviewed.length === 0 || tasks.length > MAX_DRAFTS) return;
    renameReview = { from, to, reviewed };
    renameScope.textContent = `Rename “${from}” to “${to}” on these ${reviewed.length} manual deadline(s) in this browser.`;
    renameItems.replaceChildren(...reviewed.map(task => {
      const row = document.createElement('li');
      const state = task.completed ? 'Completed' : task.snoozedUntil ? `Snooze date ${task.snoozedUntil}` : 'Not completed';
      row.textContent = `${task.title} · Due ${task.dueDate} · ${state}`;
      return row;
    }));
    status.textContent = '';
    fieldset.disabled = true;
    updateCleanupControls();
    renameCancel.focus();
  });
  renameCancel.addEventListener('click', () => {
    if (!renameReview || panel.hidden || renameReviewPanel.hidden || busy) return;
    clearSubjectRename(false);
    status.textContent = 'Rename canceled. Nothing was renamed.';
    renameName.focus();
  });
  renameConfirm.addEventListener('click', async () => {
    const review = renameReview;
    if (!review || document.visibilityState !== 'visible' || panel.hidden || renameReviewPanel.hidden ||
      !store || busy || !agendaTasksReady || editing || snoozing !== null || cleanupReview || bulkBlockedByView()) return;
    if (review.from !== bulkSubject() || review.to !== renameName.value.trim()) {
      clearSubjectRename(false);
      status.textContent = 'The selected subject or new name changed. Nothing was renamed; review again.';
      if (!renameForm.hidden) renameName.focus();
      return;
    }
    const attempt = session;
    busy = true;
    clearSubjectRename(false);
    filter.focus();
    status.textContent = 'Renaming the reviewed deadlines in this browser…';
    try {
      const result = await store.renameSubject(review, () => attempt === session && !panel.hidden &&
        document.visibilityState === 'visible' && !bulkBlockedByView() &&
        bulkSubject() === review.from && renameName.value.trim() === review.to);
      if (attempt !== session) return;
      tasks = result;
      clearDeadlineUndo();
      renameForm.reset();
      draw(false, bulkSubject() === review.from ? review.to : subjectScope());
      status.textContent = `Renamed the subject on ${review.reviewed.length} manual deadline(s) in this browser.`;
    } catch (error) {
      if (attempt === session) status.textContent = error instanceof Error ? error.message : 'Could not rename the reviewed subject.';
    } finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = false;
        updateCleanupControls();
      }
    }
  });

  cleanupTrigger.addEventListener('click', () => {
    if (cleanupTrigger.disabled || panel.hidden || !store || busy || editing || snoozing !== null ||
      cleanupReview || renameReview || bulkBlockedByView()) return;
    const subject = bulkSubject();
    if (subject === undefined) return;
    const completed = tasksForView(tasks, localDay(new Date()), subject).completed;
    if (completed.length === 0 || completed.length > MAX_DRAFTS) return;
    cleanupReview = { subject, tasks: completed.map(task => ({ ...task })) };
    cleanupScope.textContent = `${completed.length} completed manual deadline(s). ` +
      (subject ? `Subject: ${subject}.` : 'All subjects, including deadlines without a subject.');
    cleanupItems.replaceChildren(...completed.map(task => {
      const row = document.createElement('li');
      row.textContent = `${task.title} · Due ${task.dueDate} · ${task.subject || 'No subject'}`;
      return row;
    }));
    status.textContent = '';
    fieldset.disabled = true;
    updateCleanupControls();
    cleanupCancel.focus();
  });
  cleanupCancel.addEventListener('click', () => {
    if (!cleanupReview || busy || panel.hidden) return;
    clearCleanup();
    status.textContent = 'Removal canceled. Nothing was removed.';
    cleanupTrigger.focus();
  });
  cleanupConfirm.addEventListener('click', async () => {
    const review = cleanupReview;
    if (!review || panel.hidden || !store || busy || editing || snoozing !== null || review.subject !== bulkSubject() ||
      bulkBlockedByView()) return;
    const attempt = session;
    busy = true;
    clearCleanup();
    filter.focus();
    status.textContent = 'Removing the reviewed deadlines from this browser…';
    try {
      const result = await store.removeCompleted(review.tasks);
      if (attempt !== session) return;
      tasks = result;
      clearDeadlineUndo();
      draw(true);
      status.textContent = `Removed ${review.tasks.length} completed deadline(s) from this browser.`;
    } catch (error) {
      if (attempt === session) status.textContent = error instanceof Error ? error.message : 'Could not remove the reviewed deadlines.';
    } finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = false;
        updateCleanupControls();
      }
    }
  });

  const apply = async (change: DraftAction, focusLabel = '', customSnooze = false) => {
    if (busy || !store || panel.hidden || cleanupReview || renameReview) return;
    if (change.kind !== 'add' && !deadlineInCurrentScope(change.id)) {
      if ((change.kind === 'edit' || customSnooze) && dueTodayDraftHidden()) {
        refreshDueTodayView();
        status.textContent = dueTodayDraftMessage;
      }
      return;
    }
    const attempt = session;
    busy = true;
    updateCleanupControls();
    fieldset.disabled = true;
    editFields.disabled = true;
    snoozeFields.disabled = true;
    status.textContent = '';
    const recordAcknowledgment = plannerActivity.begin(change.kind);
    let keepSnoozeFocus = false;
    let focusEditReview = false;
    let focusDeadlineUndo = false;
    const undoEpoch = deadlineUndoEpoch;
    const removalControl = change.kind === 'remove' ? document.activeElement : null;
    try {
      const result = change.kind === 'remove'
        ? await store.removeReviewed(change.reviewed, change.mayWrite)
        : await store.update(change);
      if (attempt !== session) return;
      // The write transaction verifies the review even when this date is unchanged.
      // Do not replace the displayed snapshot or record Activity for an exact no-op.
      if ((change.kind === 'snooze' && change.reviewed.snoozedUntil === change.until) ||
          (change.kind === 'unsnooze' && change.reviewed.snoozedUntil === null)) {
        status.textContent = 'The snooze date is unchanged. Nothing was saved.';
        keepSnoozeFocus = customSnooze;
        return;
      }
      const canOfferUndo = deadlineUndoEpoch === undoEpoch && document.visibilityState === 'visible';
      tasks = result;
      clearDeadlineUndo();
      recordAcknowledgment();
      if (change.kind === 'add') {
        form.reset();
        defaultDraftDay = localDay(new Date());
        due.value = defaultDraftDay;
      }
      if (change.kind === 'edit' || (change.kind === 'remove' && editing?.id === change.id)) clearEdit();
      if (change.kind !== 'add' && change.id === snoozing?.id) clearSnooze();
      draw(change.kind === 'edit');
      if (change.kind === 'remove' && canOfferUndo) {
        removedDeadline = change.reviewed;
        const { title, subject, dueDate, completed, snoozedUntil } = removedDeadline;
        const state = completed ? 'Completed' : 'Not completed';
        const snooze = snoozedUntil ? ' · Snooze date: ' + snoozedUntil : '';
        deadlineUndoDetails.textContent = `${title} · Due ${dueDate} · ${subject || 'No subject'} · ${state}${snooze}`;
        deadlineUndo.hidden = false;
        focusDeadlineUndo = removalControl instanceof HTMLButtonElement && !removalControl.isConnected &&
          document.activeElement === document.body;
      }
      status.textContent = change.kind === 'remove' ? 'Draft removed from this browser.' :
        change.kind === 'edit' ? 'Deadline updated in this browser.' :
        customSnooze && change.kind === 'snooze' ? `Snoozed until ${change.until} in this browser.` : 'Draft saved in this browser.';
      if (change.kind === 'edit') focusEditButton(change.id);
      else if (customSnooze && change.kind === 'snooze') focusSnoozeButton(change.id);
      else if (focusLabel) {
        const existing = [...content.querySelectorAll('button')]
          .find(button => button.getAttribute('aria-label') === focusLabel);
        (existing ?? filter).focus();
      }
    } catch (error) {
      if (attempt === session) {
        if (customSnooze && error instanceof DeadlineReviewConflict) {
          setSnoozeReviewState('needed');
          status.textContent = 'The saved deadline changed. Nothing was saved. Review it here or cancel; your proposed date is still in the form.';
        } else if (change.kind === 'edit' && editing?.id === change.id && error instanceof DeadlineReviewConflict) {
          setEditReviewState('needed');
          status.textContent = 'The saved deadline changed or is no longer available. Nothing was saved. Review it here or cancel; your edits are still in the form.';
          focusEditReview = true;
        } else status.textContent = error instanceof Error ? error.message : 'Could not save the draft.';
        keepSnoozeFocus = customSnooze;
      }
    } finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = false;
        editFields.disabled = editForm.hidden;
        snoozeFields.disabled = snoozeForm.hidden;
        updateCleanupControls();
        if (keepSnoozeFocus && !snoozeForm.hidden && document.visibilityState === 'visible') snoozeDate.focus();
        if (focusEditReview && !editForm.hidden && document.visibilityState === 'visible') reviewEdit.focus();
        if (focusDeadlineUndo && !restoreDeadline.disabled && document.visibilityState === 'visible') restoreDeadline.focus();
      }
    }
  };

  restoreDeadline.addEventListener('click', async event => {
    const reviewed = removedDeadline;
    const db = store;
    const attempt = session;
    const active = () => attempt === session && store === db && !panel.hidden;
    const mayWrite = () => active() && removedDeadline === reviewed && restoreDeadline.isConnected &&
      !restoreDeadline.closest('[hidden], [inert]') && document.visibilityState === 'visible';
    if (!event.isTrusted || !reviewed || !db || opening || busy || editing || snoozing || cleanupReview || renameReview ||
        restoreDeadline.disabled || !mayWrite()) return;
    const hadFocus = document.activeElement === restoreDeadline;
    const record = plannerActivity.begin('undo-remove');
    busy = true;
    fieldset.disabled = true;
    updateCleanupControls();
    status.textContent = 'Restoring the removed deadline in this browser…';
    let restored: DraftTask | null = null;
    try {
      const result = await db.restoreRemoved(reviewed, mayWrite);
      // Deliver committed state to the same session even if the pre-write
      // permission was retired after the transaction put.
      if (!active()) return;
      tasks = result;
      restored = result.find(row => row.id === reviewed.id) ?? null;
      draw();
      record();
      status.textContent = 'Removed deadline restored in this browser.';
    } catch (error) {
      if (active() && removedDeadline === reviewed) {
        status.textContent = error instanceof Error ? error.message : 'Could not restore the removed deadline.';
      }
    } finally {
      if (active()) {
        clearDeadlineUndo();
        busy = false;
        fieldset.disabled = false;
        updateCleanupControls();
        if (hadFocus && document.visibilityState === 'visible' && document.activeElement === document.body &&
          (!restored || findDisplayedDeadline(restored))) filter.focus();
      }
    }
  });

  reviewSnooze.addEventListener('click', async event => {
    if (!event.isTrusted || snoozeReviewState !== 'needed' || !snoozing || !store ||
        busy || panel.hidden || snoozeForm.hidden || document.visibilityState !== 'visible') return;
    const original = snoozing;
    const local = store;
    const attempt = session;
    const currentEditor = () => session === attempt && store === local && snoozing === original &&
      !panel.hidden && !snoozeForm.hidden && snoozeReviewState === 'reading';
    setSnoozeReviewState('reading');
    status.textContent = 'Reading the current deadline from this browser…';
    try {
      const matches = (await local.read()).filter(task => task.id === original.id);
      if (!currentEditor()) return;
      const latest = matches.length === 1 ? matches[0] : undefined;
      if (!latest) {
        setSnoozeReviewState('unavailable');
        status.textContent = 'The saved deadline is no longer available. Nothing was saved. Cancel to close the editor.';
        if (document.visibilityState === 'visible') cancelSnooze.focus();
        return;
      }
      const savedSnooze = latest.snoozedUntil ? `Snoozed until ${latest.snoozedUntil}.` : 'Not snoozed.';
      snoozeReviewSummary.textContent = `Current saved deadline: ${latest.title} · Due ${latest.dueDate}` +
        (latest.subject ? ` · ${latest.subject}.` : '.') + ` ${latest.completed ? 'Completed.' : savedSnooze}`;
      snoozeReviewSummary.hidden = false;
      if (latest.completed) {
        setSnoozeReviewState('unavailable');
        status.textContent = 'This deadline is completed. Nothing was saved. Cancel to close the editor.';
        if (document.visibilityState === 'visible') cancelSnooze.focus();
        return;
      }
      snoozing = { ...latest };
      snoozeTitle.textContent = latest.title;
      setSnoozeReviewState('ready');
      status.textContent = 'Your proposed date is still in the form. Save snooze date to apply it, or cancel.';
      if (document.visibilityState === 'visible') snoozeDate.focus();
    } catch {
      if (!currentEditor()) return;
      setSnoozeReviewState('needed');
      status.textContent = 'The saved deadline could not be read. Your date is still here. Review again or cancel.';
      if (document.visibilityState === 'visible') reviewSnooze.focus();
    }
  });

  snoozeForm.addEventListener('submit', event => {
    event.preventDefault();
    if (snoozing === null || snoozeReviewState !== 'ready' || busy || panel.hidden || snoozeForm.hidden) return;
    const now = new Date();
    const today = localDay(now);
    const until = snoozeDate.value;
    snoozeDate.min = localDay(now, 1);
    if (!isLocalDay(until) || until <= today) {
      status.textContent = 'Choose a snooze date after today. Nothing was changed.';
      snoozeDate.focus();
      return;
    }
    void apply({ kind: 'snooze', id: snoozing.id, reviewed: snoozing, until, today }, '', true);
  });
  cancelSnooze.addEventListener('click', () => {
    if (snoozing === null || busy || panel.hidden) return;
    const id = snoozing.id;
    clearSnooze();
    status.textContent = 'Snooze date canceled.';
    focusSnoozeButton(id);
  });

  reviewEdit.addEventListener('click', async event => {
    if (!event.isTrusted || reviewEdit.disabled || !editForm.contains(reviewEdit) ||
        reviewEdit.closest('[hidden], [inert]') || editReviewState !== 'needed' || !editing || !store ||
        busy || panel.hidden || editForm.hidden || document.visibilityState !== 'visible') return;
    const original = editing;
    const local = store;
    const attempt = session;
    const currentEditor = () => session === attempt && store === local && editing === original &&
      !panel.hidden && !editForm.hidden && editReviewState === 'reading';
    setEditReviewState('reading');
    status.textContent = 'Reading the current deadline from this browser…';
    try {
      const matches = (await local.read()).filter(task => task.id === original.id);
      if (!currentEditor()) return;
      if (document.visibilityState !== 'visible') {
        setEditReviewState('needed');
        status.textContent = 'Review the saved deadline again when you return. Your edits are still here.';
        return;
      }
      const latest = matches.length === 1 ? matches[0] : undefined;
      if (!latest) {
        setEditReviewState('unavailable');
        status.textContent = 'The saved deadline is no longer available. Nothing was saved. Cancel to close the editor.';
        cancelEdit.focus();
        return;
      }
      editing = { ...latest };
      setEditReviewState('ready');
      editReviewSummary.textContent = `Current saved deadline: ${latest.title} · Due ${latest.dueDate} · ${latest.subject || 'No subject'}.`;
      editReviewSummary.hidden = false;
      status.textContent = 'Your edits are still in the form. Save changes applies the displayed title, subject and date, or cancel.';
      editTitle.focus();
    } catch {
      if (!currentEditor()) return;
      setEditReviewState('needed');
      status.textContent = 'The saved deadline could not be read. Your edits are still here. Review again or cancel.';
      if (document.visibilityState === 'visible') reviewEdit.focus();
    }
  });
  editForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!editing || editReviewState !== 'ready' || editForm.hidden) return;
    const { id, title, subject, dueDate } = editing;
    void apply({ kind: 'edit', id, expected: { title, subject, dueDate },
      input: { title: editTitle.value, subject: editSubject.value, dueDate: editDue.value } });
  });
  cancelEdit.addEventListener('click', () => {
    if (!editing || busy || panel.hidden) return;
    const { id } = editing;
    clearEdit();
    status.textContent = 'Deadline edit canceled.';
    focusEditButton(id);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      cancelDueTodayWake();
      if (renameReview) {
        clearSubjectRename(true);
        status.textContent = 'Rename review closed when this tab was hidden. Nothing was renamed.';
      }
      return;
    }
    if (!refreshDueTodayView()) scheduleDueTodayWake();
    if (panel.hidden || !store || busy) return;
    const now = new Date();
    if (drawnDay !== localDay(now)) draw();
    else drawNextAction(now);
  });
  filter.addEventListener('change', () => {
    if (cleanupReview) {
      clearCleanup();
      status.textContent = 'Subject filter changed. Nothing was removed.';
    }
    const wasRenaming = renameReview !== null;
    clearSubjectRename(true);
    if (wasRenaming) status.textContent = 'Subject filter changed. Nothing was renamed.';
    drawManualRows(localDay(new Date()));
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const fields = new FormData(form);
    void apply({ kind: 'add', input: { id: crypto.randomUUID(), title: String(fields.get('title') ?? ''),
      subject: String(fields.get('subject') ?? ''), dueDate: due.value } });
  });

  const loadStorage = async (attempt: number) => {
    if (opening || store || panel.hidden || attempt !== session) return;
    opening = true;
    // Keep an explicit retry keyboard-focusable while rejecting duplicate clicks.
    retry.setAttribute('aria-disabled', 'true');
    status.textContent = 'Reading drafts from this browser…';
    setCapacity(draftCapacity, 'Reading saved manual deadline count…');
    setCapacity(blockCapacity, 'Reading saved manual study block count…');
    try {
      const db = await openDraftStore(window.indexedDB);
      if (attempt !== session) { db.close(); return; }
      store = db;
      void studyHours?.show(db);
      void studyBlocks?.show(db);
      const result = await db.read();
      if (attempt !== session) return;
      tasks = result;
      agendaTasksReady = true;
      subjectShelf?.show();
      showManualCopy(db);
      draw();
      fieldset.disabled = false;
      filter.disabled = false;
      status.textContent = '';
      if (document.activeElement === retry) filter.focus();
      retry.hidden = true;
    } catch {
      if (attempt !== session) return;
      status.textContent = 'Browser storage is unavailable. Drafts cannot be saved.';
      retry.hidden = store !== null;
      setCapacity(draftCapacity, 'Manual deadline count unavailable.');
      if (queueSummary) setCapacity(queueSummary, queuePlaceholder);
      drawRailProgress(null);
      if (!store) {
        setCapacity(blockCapacity, 'Manual study block count unavailable.');
        slot?.unavailable();
      }
      agenda?.unavailable();
      subjectsSummary?.clear('Manual subjects could not be read from browser storage.');
      subjectShelf?.reset();
      nextAction?.clear('Your local plan could not be read.');
      prep?.unavailable();
      manualWeek?.unavailable();
    } finally {
      if (attempt === session) {
        opening = false;
        retry.removeAttribute('aria-disabled');
      }
    }
  };

  retry.addEventListener('click', () => {
    if (retry.hidden || opening || store || panel.hidden) return;
    // A root open failure never provided a usable local handle or form values.
    slot?.reset(true);
    prep?.reset();
    manualWeek?.reset();
    agenda?.clear();
    subjectsSummary?.clear('Reading manual deadlines from this browser…');
    nextAction?.clear('Reading your local plan…');
    void loadStorage(session);
  });

  const prepareCalendarDeadline: PrepareCalendarDeadline = (title, date) => {
    if (panel.hidden || !store || opening || busy || !agendaTasksReady || fieldset.disabled ||
      studyHours?.saving() || studyBlocks?.saving() || !title.trim() || title.length > 160 || !isLocalDay(date)) {
      return 'unavailable';
    }
    if (editing || snoozing !== null || titleInput.value !== '' || subjectInput.value !== '' ||
      due.value !== defaultDraftDay || due.validity.badInput) return 'dirty';
    titleInput.value = title;
    due.value = date;
    status.textContent = 'Review the copied title and date. Use Add draft to save it manually.';
    titleInput.focus();
    return 'prepared';
  };

  const appendReviewedDeadlines = async (rows: readonly DraftDetails[], mayWrite: () => boolean) => {
    const refuse = (message: string) => ({ added: false, message });
    const stale = refuse('The deadline copy review is no longer current. Nothing was added.');
    if (panel.hidden || !mayWrite()) return stale;
    if (!store || opening || busy || !agendaTasksReady || fieldset.disabled || editing ||
      snoozing !== null || cleanupReview || renameReview) {
      return refuse('Finish or cancel open deadline edits, or wait for pending work, then review again. Nothing was added.');
    }
    const attempt = session;
    const destination = store;
    const sameSession = () => attempt === session && !panel.hidden && store === destination;
    const current = () => sameSession() && mayWrite();
    busy = true;
    fieldset.disabled = true;
    updateCleanupControls();
    try {
      let result: DraftTask[];
      try {
        result = await destination.appendDeadlinesFromCopy(rows.map(row => ({ ...row, id: crypto.randomUUID() })), current);
      } catch (error) {
        if (!current()) return stale;
        return refuse(error instanceof Error ? error.message : 'Could not add the deadlines. Nothing was added.');
      }
      // Approving the write and delivering its acknowledged result are separate.
      // A retired review cannot undo a commit, and a new/locked tab cannot see it.
      if (sameSession()) {
        tasks = result;
        clearDeadlineUndo();
        draw(true);
      }
      return { added: true, message: `${rows.length} new manual deadline(s) added in this browser.` };
    } finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = false;
        updateCleanupControls();
      }
    }
  };
  const appendReviewedStudyBlocks = async (rows: readonly StudyBlockDetails[], mayWrite: () => boolean) => {
    const stale = { added: false, message: 'The study block copy review is no longer current. No blocks were added.' };
    if (panel.hidden || !mayWrite()) return stale;
    if (!store || opening || busy || !agendaTasksReady || !studyBlocks?.restoreReady() || studyBlocks.dirty()) {
      return { added: false, message: 'Finish or clear the current study block draft, then review again. No blocks were added.' };
    }
    const attempt = session;
    const destination = store;
    const sameSession = () => attempt === session && !panel.hidden && store === destination;
    const current = () => sameSession() && mayWrite() && !studyBlocks.dirty();
    busy = true;
    studyBlocks.lockRestore(true);
    try {
      let next: StudyBlock[];
      try {
        next = await destination.appendStudyBlocksFromCopy(rows.map(block => ({ ...block, id: crypto.randomUUID() })), current);
      } catch (error) {
        if (!current()) return stale;
        return { added: false, message: error instanceof Error ? error.message : 'Could not recover the selected blocks.' };
      }
      // The store resolves only after commit. Retiring the local review may
      // prevent a write, but cannot undo an acknowledged transaction.
      if (sameSession()) studyBlocks.acceptSavedBlocks(next);
      return { added: true, message: `${rows.length} recovered study block(s) added in this browser. Existing blocks were not replaced.` };
    } finally {
      if (attempt === session) {
        busy = false;
        studyBlocks.lockRestore(false);
        updateCleanupControls();
      }
    }
  };
  const clearDeadlinePaste = wireDeadlinePaste(panel, appendReviewedDeadlines);
  const clearCopyInspection = wirePlannerCopyInspection(panel, async (rows, mayWrite) =>
    (await appendReviewedDeadlines(rows, mayWrite)).message, block => {
    const outcome = !store || opening || busy || !agendaTasksReady
      ? 'unavailable' : studyBlocks?.prepare(block, block.title);
    return outcome === 'prepared' ? 'Copied to the new study block form. Nothing was added.' :
      outcome === 'dirty' ? 'Finish or clear your study block draft first. Nothing was changed.' :
        'The manual study block form is unavailable. Nothing was changed.';
  }, hours => {
    const outcome = !store || opening || busy || !agendaTasksReady ? 'unavailable' : studyHours?.prepare(hours);
    return outcome === 'prepared' ? 'Copied to the Preferred study hours form. Nothing was saved.' :
      outcome === 'unchanged' ? 'Those study hours are already saved in this browser. Nothing was changed.' :
        outcome === 'dirty' ? 'Finish or clear your unsaved study hours first. Nothing was changed.' :
          'The Preferred study hours form is unavailable. Nothing was changed.';
  }, appendReviewedStudyBlocks);

  const clearRestore = wireManualPlannerRestore(panel, async (bytes, includesSubjects) => {
    if (panel.hidden) return 'stale';
    if (!store || opening || busy || !agendaTasksReady || fieldset.disabled || !studyHours?.restoreReady() ||
      !studyBlocks?.restoreReady() || editing || snoozing !== null || cleanupReview || renameReview ||
      titleInput.value !== '' || subjectInput.value !== '' || due.value !== defaultDraftDay || due.validity.badInput ||
      studyHours.dirty() || studyBlocks.dirty() || (includesSubjects && !subjectShelf?.canRestore())) return 'blocked';
    const attempt = session;
    busy = true;
    fieldset.disabled = true;
    studyHours.lockRestore(true);
    studyBlocks.lockRestore(true);
    updateCleanupControls();
    try {
      const result = await store.restoreManualCopy(bytes, () => attempt === session && !panel.hidden &&
        (!includesSubjects || subjectShelf?.canRestore() === true));
      if (attempt !== session) return 'stale';
      if (result.kind !== 'restored') return result.kind === 'empty' ? 'failed' : result.kind;
      clearDeadlineUndo();
      tasks = result.copy.deadlines;
      studyHours.acceptRestore(result.copy.preferredStudyHours);
      studyBlocks.acceptSavedBlocks(result.copy.studyBlocks);
      if (result.copy.version === 2 && result.copy.savedSubjects.length) subjectShelf?.acceptRestored(result.copy.savedSubjects);
      draw();
      return 'restored';
    } catch { return attempt === session ? 'failed' : 'stale'; }
    finally {
      if (attempt === session) {
        busy = false;
        fieldset.disabled = false;
        studyHours.lockRestore(false);
        studyBlocks.lockRestore(false);
        updateCleanupControls();
      }
    }
  }, async includesSubjects => {
    if (panel.hidden || !store || opening) return null;
    const attempt = session;
    try {
      const destination = await store.checkManualRestoreDestination(includesSubjects);
      return attempt === session && !panel.hidden ? destination : null;
    } catch { return null; }
  });

  const show = (visible: boolean) => {
    if (visible === !panel.hidden) return;
    const attempt = ++session;
    panel.hidden = !visible;
    if (queueSummary) setCapacity(queueSummary, queuePlaceholder);
    drawRailProgress(null);
    showManualCopy(null);
    updateDeadlineCalendar(null);
    clearDeadlineUndo();
    plannerActivity.clear();
    clearCopyInspection();
    clearDeadlinePaste();
    clearRestore();
    studyHours?.reset();
    studyBlocks?.reset();
    slot?.reset(visible);
    prep?.reset();
    manualWeek?.reset();
    agendaTasksReady = false;
    agendaBlocks = null;
    agendaHours = 'reading';
    canvasBlocksReady = false;
    notifyStudyInputs();
    agenda?.showSavedFileDeadlineCounts('hidden');
    agenda?.clear();
    subjectsSummary?.clear(visible ? 'Reading manual deadlines from this browser…' : '');
    subjectShelf?.reset();
    nextAction?.clear(visible ? 'Reading your local plan…' : '');
    fieldset.disabled = true;
    filter.disabled = true;
    busy = false;
    opening = false;
    retry.hidden = true;
    retry.removeAttribute('aria-disabled');
    if (!visible) {
      setCapacity(draftCapacity, '');
      setCapacity(blockCapacity, '');
      store?.close();
      store = null;
      tasks = [];
      appliedQuery = '';
      dueTodayOnly = false;
      drawnManualDay = '';
      cancelDueTodayWake();
      search.value = '';
      searchStatus.textContent = '';
      clearSubjectRename(true);
      clearCleanup();
      clearEdit();
      clearSnooze();
      defaultDraftDay = '';
      form.reset();
      filter.replaceChildren(new Option('All subjects', ''));
      drawnSubjectScope = '';
      status.textContent = '';
      content.replaceChildren();
      return;
    }
    defaultDraftDay = localDay(new Date());
    due.value = defaultDraftDay;
    void loadStorage(attempt);
  };

  return {
    show,
    prepareCalendarDeadline,
    prepareCanvasStudyBlock,
    previewCanvasDeadline(due: string | number, now: Date): CanvasStudyPreview {
      if (panel.hidden || opening || busy || !store || !agendaHours ||
          typeof agendaHours !== 'object' || !agendaBlocks || !canvasBlocksReady) return { kind: 'unavailable' };
      return typeof due === 'number' ? previewCanvasTimedStudySlot(agendaHours, agendaBlocks, due, now) :
        previewCanvasDateStudySlot(agendaHours, agendaBlocks, due, now);
    },
    previewCanvasWeek(deadlines: CanvasToday['deadlines'], now: Date,
      exclusions: readonly ReviewedCalendarExclusion[] = []): CanvasWeekPreview {
      if (panel.hidden || opening || busy || !store || !agendaHours ||
          typeof agendaHours !== 'object' || !agendaBlocks || !canvasBlocksReady) return { kind: 'unavailable' };
      if (exclusions.length > MAX_WEEK_CALENDAR_EXCLUSIONS ||
          new Set(exclusions.map(value => value.identity)).size !== exclusions.length ||
          exclusions.some(value => value.source !== exclusions[0]?.source || !value.isCurrent(now))) return { kind: 'unavailable' };
      return previewCanvasStudyWeek(deadlines, agendaHours, agendaBlocks, now, exclusions.map(value => value.interval));
    },
    avoidCalendarEvent(interval: TemporaryCalendarConflict) { return slot?.avoidCalendarEvent(interval) ?? false; },
    avoidWeeklyCalendarEvent(exclusion: ReviewedCalendarExclusion) { return manualWeek?.avoidCalendarEvent(exclusion) ?? false; },
    clearCalendarConflict() {
      slot?.clearCalendarConflict();
      manualWeek?.clearCalendarConflict();
    },
    showSavedFileDeadlineCounts(scope: SavedFileDeadlineScope) { agenda?.showSavedFileDeadlineCounts(scope); },
  };
}
