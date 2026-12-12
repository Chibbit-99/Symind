export type DraftTask = {
  id: string;
  title: string;
  subject: string;
  dueDate: string;
  completed: boolean;
  snoozedUntil: string | null;
};
export type DraftDetails = Pick<DraftTask, 'title' | 'subject' | 'dueDate'>;
export type DraftInput = DraftDetails & Pick<DraftTask, 'id'>;
export type DraftChange =
  | { kind: 'add'; input: DraftInput }
  | { kind: 'edit'; id: string; expected: DraftDetails; input: DraftDetails }
  | { kind: 'complete' | 'reopen' | 'unsnooze'; id: string; reviewed: DraftTask }
  | { kind: 'snooze'; id: string; reviewed: DraftTask; until: string; today: string };
export const MAX_DRAFTS = 200;
export const MAX_DEADLINES_FROM_COPY = 5;
export type StudyHours = { start: string; end: string };
type StudyHoursWrite = { kind: 'saved' | 'stale' } | { kind: 'changed'; current: StudyHours | null };
const studyHoursKey = 'study-hours';
const studyBlocksKey = 'study-blocks';
const subjectShelfKey = 'saved-subject-names-v1';
export const MAX_SAVED_SUBJECTS = 32;
export const MAX_SAVED_SUBJECT_NAME = 60;
export type SavedSubject = { id: string; name: string };
type SubjectShelfMutation = { kind: 'remember' | 'forget'; subject: SavedSubject };
type SubjectShelfResult = { kind: 'saved' | 'duplicate' | 'full' | 'changed'; subjects: SavedSubject[] } |
  { kind: 'stale' };

export function savedSubjectName(raw: string): string | null {
  return raw.length <= MAX_SAVED_SUBJECT_NAME && !/\p{Cc}/u.test(raw) ? raw.trim() || null : null;
}

function checkedSavedSubjects(value: unknown): SavedSubject[] {
  if (!Array.isArray(value) || value.length > MAX_SAVED_SUBJECTS) throw new Error('Saved subject names are unavailable.');
  const ids = new Set<string>(), names = new Set<string>();
  for (const entry of value) {
    if (!entry || Object.keys(entry).length !== 2 || typeof entry.id !== 'string' ||
      !/^[a-z0-9-]{1,64}$/.test(entry.id) || typeof entry.name !== 'string' || savedSubjectName(entry.name) !== entry.name ||
      ids.has(entry.id) || names.has(entry.name)) throw new Error('Saved subject names are unavailable.');
    ids.add(entry.id);
    names.add(entry.name);
  }
  return value;
}
export const MAX_STUDY_BLOCKS = 100;
export type StudyBlockDetails = StudyHours & { title: string; day: string };
export const MAX_STUDY_BLOCKS_FROM_COPY = 5;
export type StudyBlock = StudyBlockDetails & { id: string };
export type StudyBlockChange =
  | { kind: 'add'; block: StudyBlock }
  | { kind: 'remove'; reviewed: StudyBlock; mayWrite: () => boolean }
  | { kind: 'undo-remove'; reviewed: StudyBlock; mayWrite: () => boolean }
  | { kind: 'edit'; id: string; expected: StudyBlockDetails; input: StudyBlockDetails };
export const MAX_WEEK_DEADLINES = 5;
export type ReviewedStudyWeek = {
  selected: readonly DraftTask[];
  hours: StudyHours;
  existingBlocks: readonly StudyBlock[];
  sessions: readonly { deadlineId: string; block: StudyBlock }[];
};
type SaveStudyWeekResult = { kind: 'added'; blocks: StudyBlock[] } | { kind: 'stale' | 'capacity' | 'invalid' };

export type ReviewedStudyBlockCopy = { source: StudyBlock; day: string; id: string };
export type ReviewedWeeklyStudyBlockCopy = {
  source: StudyBlock; targets: readonly Pick<StudyBlock, 'day' | 'id'>[];
};
const MAX_WEEKLY_COPIES = 4;
type StudyBlockMutation = StudyBlockChange |
  ({ kind: 'copy'; mayWrite: () => boolean } & ReviewedStudyBlockCopy) |
  ({ kind: 'copy-weekly'; mayWrite: () => boolean } & ReviewedWeeklyStudyBlockCopy) |
  { kind: 'append-from-copy'; reviewed: readonly StudyBlock[]; mayWrite: () => boolean };
const wallTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function validateStudyHours({ start, end }: StudyHours): StudyHours {
  if (typeof start !== 'string' || typeof end !== 'string' || start.length !== 5 || end.length !== 5 ||
    !wallTime.test(start) || !wallTime.test(end) || start >= end) {
    throw new Error('Choose a start time before the end time on the same day.');
  }
  return { start, end };
}

export function orderedStudyBlocks(blocks: readonly StudyBlock[]): StudyBlock[] {
  return [...blocks].sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start) ||
    a.end.localeCompare(b.end) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export function overlappingStudyBlocks(block: StudyBlock, blocks: readonly StudyBlock[]): StudyBlock[] {
  // A block ending exactly when another starts is not an overlap.
  return blocks.filter(other => other.id !== block.id && other.day === block.day &&
    block.start < other.end && other.start < block.end);
}

function validateStudyBlock(block: StudyBlock): StudyBlock {
  const { id, day, title: rawTitle } = block;
  const title = rawTitle.trim();
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(id) || !isLocalDay(day) || !title || title.length > 160) {
    throw new Error('Enter a title and a valid date for the study block.');
  }
  const { start, end } = validateStudyHours(block);
  return { id, day, title, start, end };
}

function sameBlockDetails(a: StudyBlockDetails, b: StudyBlockDetails): boolean {
  return a.title === b.title && a.day === b.day && a.start === b.start && a.end === b.end;
}

function copyReviewedStudyBlock(blocks: StudyBlock[], { source, day, id }: ReviewedStudyBlockCopy): StudyBlock[] {
  const matches = blocks.filter(block => block.id === source.id);
  const [current] = matches;
  if (matches.length !== 1 || !current || !sameBlockDetails(current, source)) {
    throw new Error('The reviewed study block changed or is no longer available. Nothing was copied. Reload and review again.');
  }
  if (!isLocalDay(day) || day === current.day) throw new Error('Choose a different valid date. Nothing was copied.');
  const copy = validateStudyBlock({ ...current, day, id });
  if (blocks.some(block => block.id === copy.id)) throw new Error('The copy ID already exists. Nothing was copied.');
  if (blocks.some(block => sameBlockDetails(block, copy))) {
    throw new Error('This study block already exists on that date. Nothing was copied.');
  }
  if (blocks.length >= MAX_STUDY_BLOCKS) throw new Error('This browser’s study block list is full. Nothing was copied.');
  return [...blocks, copy];
}

export function weeklyStudyBlockCopyDates(sourceDay: string, first: string, count: number): string[] | null {
  if (!Number.isInteger(count) || count < 2 || count > MAX_WEEKLY_COPIES || !isLocalDay(sourceDay) || !isLocalDay(first)) return null;
  // Add whole Gregorian dates; a timezone offset is never part of these wall-clock blocks.
  const day = new Date(first + 'T00:00:00Z');
  const days: string[] = [];
  for (let index = 0; index < count; index++) {
    const date = day.toISOString().slice(0, 10);
    if (!isLocalDay(date) || date === sourceDay) return null;
    days.push(date);
    day.setUTCDate(day.getUTCDate() + 7);
  }
  return days;
}

function copyReviewedWeeklyStudyBlock(blocks: StudyBlock[], review: ReviewedWeeklyStudyBlockCopy): StudyBlock[] {
  const { source, targets } = review;
  const matching = blocks.filter(block => block.id === source.id);
  const [current] = matching;
  if (!current || matching.length !== 1 || !sameBlockDetails(current, source)) {
    throw new Error('The reviewed study block changed or is no longer available. No weekly copies were added. Reload and review again.');
  }
  const expected = weeklyStudyBlockCopyDates(current.day, targets[0]?.day ?? '', targets.length);
  if (!expected || targets.some(({ day }, index) => day !== expected[index])) {
    throw new Error('The reviewed weekly dates are not valid. No weekly copies were added.');
  }
  if (blocks.length + targets.length > MAX_STUDY_BLOCKS) {
    throw new Error('This browser does not have room for every weekly copy. None were added.');
  }
  const ids = new Set(blocks.map(block => block.id));
  const copies = targets.map(({ day, id }) => {
    const copy = validateStudyBlock({ ...current, day, id });
    if (ids.has(copy.id)) throw new Error('A copy ID already exists. No weekly copies were added.');
    ids.add(copy.id);
    if (overlappingStudyBlocks(copy, blocks).length) {
      throw new Error('A weekly copy overlaps an existing manual study block. None were added.');
    }
    return copy;
  });
  return [...blocks, ...copies];
}

function appendStudyBlockCopies(blocks: StudyBlock[], reviewed: readonly StudyBlock[]): StudyBlock[] {
  try {
    if (!Array.isArray(blocks) || blocks.length > MAX_STUDY_BLOCKS ||
        new Set(blocks.map(block => block.id)).size !== blocks.length ||
        blocks.some(block => !sameBlockDetails(block, validateStudyBlock(block)))) throw new Error();
  } catch { throw new Error('The saved study block list could not be verified. No blocks were added.'); }
  if (blocks.length + reviewed.length > MAX_STUDY_BLOCKS) throw new Error('Not enough room for every selected block. No blocks were added.');
  const next = [...blocks];
  for (const block of reviewed) {
    if (next.some(existing => existing.id === block.id || sameBlockDetails(existing, block)) ||
        overlappingStudyBlocks(block, next).length) {
      throw new Error('A selected block duplicates or overlaps another block. No blocks were added.');
    }
    next.push(block);
  }
  return next;
}

function applyStudyBlockChange(blocks: StudyBlock[], change: StudyBlockChange): StudyBlock[] {
  if (change.kind === 'add') {
    const next = validateStudyBlock(change.block);
    if (blocks.some(block => block.id === next.id)) return blocks;
    if (blocks.length >= MAX_STUDY_BLOCKS) throw new Error('This browser’s study block list is full. Remove a block first.');
    return [...blocks, next];
  }

  if (change.kind === 'remove') {
    const { reviewed } = change;
    const checked = validateStudyBlock(reviewed);
    const matches = blocks.filter(block => block.id === reviewed.id);
    const [current] = matches;
    if (matches.length !== 1 || !current || !sameBlockDetails(current, reviewed) || !sameBlockDetails(checked, reviewed)) {
      throw new Error('The reviewed study block changed or is no longer available. Reload and review it again. Nothing was removed.');
    }
    return blocks.filter(block => block !== current);
  }

  if (change.kind === 'undo-remove') {
    const next = validateStudyBlock(change.reviewed);
    if (!sameBlockDetails(next, change.reviewed) || blocks.some(block => block.id === next.id || sameBlockDetails(block, next))) {
      throw new Error('This study block is already present or cannot be restored exactly. Nothing was restored.');
    }
    if (blocks.length >= MAX_STUDY_BLOCKS) {
      throw new Error('This browser’s study block list is full. Nothing was restored.');
    }
    return [...blocks, next];
  }

  const current = blocks.find(block => block.id === change.id);
  if (!current) throw new Error('That study block is no longer available. Refresh the list.');
  if (!sameBlockDetails(current, change.expected)) {
    throw new Error('This study block changed in another tab. Reload before editing it again.');
  }
  const next = validateStudyBlock({ ...change.input, id: current.id });
  if (sameBlockDetails(current, next)) return blocks;
  return blocks.map(block => block.id === current.id ? next : block);
}

function storedStudyHours(value: unknown): StudyHours | null {
  if (!value || typeof value !== 'object' || !('start' in value) || !('end' in value) ||
    typeof value.start !== 'string' || typeof value.end !== 'string') return null;
  try { return validateStudyHours({ start: value.start, end: value.end }); }
  catch { return null; }
}

export function isLocalDay(value: string): boolean {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function localDay(date: Date, daysFromNow = 0): string {
  // Noon avoids moving a floating date by converting through UTC or a DST midnight.
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + daysFromNow, 12);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(v => String(v).padStart(2, '0')).join('-');
}

export function tasksForView(tasks: DraftTask[], today: string, subject = '') {
  const groups = { due: [] as DraftTask[], later: [] as DraftTask[],
    snoozed: [] as DraftTask[], completed: [] as DraftTask[] };
  for (const task of [...tasks].sort((a, b) => a.dueDate.localeCompare(b.dueDate) ||
    a.title.localeCompare(b.title) || a.id.localeCompare(b.id))) {
    if (subject && task.subject !== subject) continue;
    if (task.completed) groups.completed.push(task);
    else if (task.snoozedUntil && task.snoozedUntil > today) groups.snoozed.push(task);
    else if (task.dueDate <= today) groups.due.push(task);
    else groups.later.push(task);
  }
  return groups;
}

function validateDraftDetails({ title: rawTitle, subject: rawSubject, dueDate }: DraftDetails): DraftDetails {
  const title = rawTitle.trim();
  const subject = rawSubject.trim();
  if (!title || title.length > 160 || subject.length > 60 || !isLocalDay(dueDate)) {
    throw new Error('Enter a title, a valid due date, and an optional subject.');
  }
  return { title, subject, dueDate };
}

function sameDraftDetails(a: DraftDetails, b: DraftDetails): boolean {
  return a.title === b.title && a.subject === b.subject && a.dueDate === b.dueDate;
}

export class DeadlineReviewConflict extends Error {}

function apply(drafts: DraftTask[], change: DraftChange): DraftTask[] {
  if (change.kind === 'add') {
    const { id } = change.input;
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(id)) throw new Error('The draft ID is invalid.');
    const details = validateDraftDetails(change.input);
    if (drafts.some(task => task.id === id)) return drafts;
    if (drafts.length >= MAX_DRAFTS) throw new Error('The browser draft list is full. Remove a draft first.');
    return [...drafts, { id, ...details, completed: false, snoozedUntil: null }];
  }
  const task = drafts.find(draft => draft.id === change.id);
  if (!task) throw new DeadlineReviewConflict('That draft is no longer available. Refresh the list.');
  if (change.kind !== 'edit') {
    const { reviewed } = change;
    if (reviewed.id !== task.id || drafts.filter(draft => draft.id === task.id).length !== 1 ||
      !sameDraftDetails(task, reviewed) || task.completed !== reviewed.completed || task.snoozedUntil !== reviewed.snoozedUntil) {
      throw new DeadlineReviewConflict('This deadline changed in another tab. Nothing was changed. Reload and try again.');
    }
  }
  let next: DraftTask;
  if (change.kind === 'edit') {
    if (!sameDraftDetails(task, change.expected) || drafts.filter(draft => draft.id === task.id).length !== 1) {
      throw new DeadlineReviewConflict('This deadline was changed in another tab. Review the saved deadline before editing it again.');
    }
    const details = validateDraftDetails(change.input);
    if (sameDraftDetails(task, details)) return drafts;
    next = { ...task, ...details };
  } else if (change.kind === 'complete' || change.kind === 'reopen') {
    const completed = change.kind === 'complete';
    if (task.completed === completed) return drafts;
    next = { ...task, completed, snoozedUntil: null };
  } else if (change.kind === 'snooze') {
    if (task.completed || !isLocalDay(change.today) || !isLocalDay(change.until) || change.until <= change.today) {
      throw new Error('Choose a future day for a draft that is not completed.');
    }
    if (task.snoozedUntil === change.until) return drafts;
    next = { ...task, snoozedUntil: change.until };
  } else {
    if (task.snoozedUntil === null) return drafts;
    next = { ...task, snoozedUntil: null };
  }
  return drafts.map(draft => draft.id === task.id ? next : draft);
}

export type ReviewedSubjectRename = { from: string; to: string; reviewed: readonly DraftTask[] };
type DraftMutation = DraftChange | { kind: 'remove-completed'; reviewed: readonly DraftTask[] } |
  { kind: 'append-from-copy'; reviewed: readonly DraftInput[]; mayWrite: () => boolean } |
  { kind: 'remove-reviewed'; reviewed: DraftTask; mayWrite: () => boolean } |
  { kind: 'restore-removed'; reviewed: DraftTask; mayWrite: () => boolean } |
  ({ kind: 'rename-subject'; mayWrite: () => boolean } & ReviewedSubjectRename);

function appendReviewedCopy(drafts: unknown, reviewed: readonly DraftInput[]): DraftTask[] {
  const unavailable = 'The saved deadline list is unavailable. Nothing was added.';
  if (!Array.isArray(drafts) || drafts.length > MAX_DRAFTS || Object.keys(drafts).length !== drafts.length) {
    throw new Error(unavailable);
  }
  try { exportArray(drafts, MAX_DRAFTS, normalizeSavedDeadline); }
  catch { throw new Error(unavailable); }
  if (drafts.length + reviewed.length > MAX_DRAFTS) {
    throw new Error('Not enough room for every selected deadline. Nothing was added.');
  }
  let result = drafts;
  for (const input of reviewed) {
    if (result.some(task => task.id === input.id ||
      sameDraftDetails(task, input))) {
      throw new Error('A matching deadline is already saved or appears twice in the selection. Nothing was added.');
    }
    result = apply(result, { kind: 'add', input });
  }
  return result;
}

export function validateSubjectRename(from: string, rawDestination: string): string {
  const to = rawDestination.trim();
  if (!from || from !== from.trim() || from.length > 60 || !to || to.length > 60 ||
      /\p{Cc}/u.test(from) || /\p{Cc}/u.test(to) || to === from) {
    throw new Error('Choose a different, non-empty subject name of up to 60 characters.');
  }
  return to;
}

const changedSubject = 'The reviewed subject changed. Nothing was renamed. Reload and review again.';
const takenSubject = 'That subject already exists. Nothing was renamed; merging is not supported.';

function renameReviewedSubject(drafts: DraftTask[], { from, to, reviewed }: ReviewedSubjectRename): DraftTask[] {
  if (drafts.length > MAX_DRAFTS || new Set(drafts.map(draft => draft.id)).size !== drafts.length) {
    throw new Error(changedSubject);
  }
  const latest = drafts.filter(draft => draft.subject === from);
  if (latest.length !== reviewed.length) throw new Error(changedSubject);
  const byId = new Map(reviewed.map(draft => [draft.id, draft]));
  if (byId.size !== reviewed.length || latest.some(actual => {
    const expected = byId.get(actual.id);
    return !expected || !/^[a-zA-Z0-9-]{1,64}$/.test(expected.id) || !sameDraftDetails(actual, expected) ||
      actual.completed !== expected.completed || actual.snoozedUntil !== expected.snoozedUntil;
  })) throw new Error(changedSubject);
  if (drafts.some(draft => draft.subject === to)) throw new Error(takenSubject);
  return drafts.map(draft => draft.subject === from ? { ...draft, subject: to } : draft);
}

const changedDeadline = 'The reviewed deadline changed or is gone. Nothing was removed. Reload and review again.';

function removeReviewedDeadline(drafts: DraftTask[], reviewed: DraftTask): DraftTask[] {
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(reviewed.id) || drafts.length > MAX_DRAFTS) throw new Error(changedDeadline);
  const matches = drafts.filter(draft => draft.id === reviewed.id);
  const current = matches[0];
  if (matches.length !== 1 || !current || !sameDraftDetails(current, reviewed) ||
      current.completed !== reviewed.completed || current.snoozedUntil !== reviewed.snoozedUntil) {
    throw new Error(changedDeadline);
  }
  return drafts.filter(draft => draft.id !== reviewed.id);
}

function restoreRemovedDeadline(drafts: unknown, reviewed: DraftTask): DraftTask[] {
  const unavailable = 'The saved deadline list is unavailable. Nothing was restored.';
  if (!Array.isArray(drafts)) throw new Error(unavailable);
  let current: DraftTask[];
  try { current = exportArray(drafts, MAX_DRAFTS, normalizeSavedDeadline); }
  catch { throw new Error(unavailable); }
  if (current.some(task => task.id === reviewed.id)) {
    throw new Error('That deadline ID is already in use. Nothing was restored.');
  }
  if (current.length === MAX_DRAFTS) throw new Error('The browser draft list is full. Nothing was restored.');
  let restored: DraftTask;
  try { restored = normalizeSavedDeadline(reviewed); }
  catch { throw new Error('The removed deadline is invalid. Nothing was restored.'); }
  return [...drafts, restored];
}

const changedCompleted = 'The reviewed completed deadlines changed. Nothing was removed. Reload and review again.';

function removeReviewedCompleted(drafts: DraftTask[], reviewed: readonly DraftTask[]): DraftTask[] {
  if (drafts.length > MAX_DRAFTS) throw new Error(changedCompleted);
  const byId = new Map(drafts.map(draft => [draft.id, draft]));
  if (byId.size !== drafts.length) throw new Error(changedCompleted);
  const remove = new Set<string>();
  for (const expected of reviewed) {
    const actual = byId.get(expected.id);
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(expected.id) || remove.has(expected.id) || expected.completed !== true ||
        !actual || actual.completed !== true || actual.snoozedUntil !== expected.snoozedUntil ||
        !sameDraftDetails(actual, expected)) {
      throw new Error(changedCompleted);
    }
    remove.add(expected.id);
  }
  return drafts.filter(draft => !remove.has(draft.id));
}

export const MAX_MANUAL_PLANNER_COPY_BYTES = 512 * 1024;
const invalidPlannerCopy = 'Saved manual planner data could not be verified. No copy was prepared.';

function exportField(input: unknown, key: string): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(invalidPlannerCopy);
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  if (!descriptor || !('value' in descriptor)) throw new Error(invalidPlannerCopy);
  return descriptor.value;
}

function exportString(input: unknown, key: string, limit: number): string {
  const value = exportField(input, key);
  if (typeof value !== 'string' || value.length > limit) throw new Error(invalidPlannerCopy);
  return value;
}

function exportId(input: unknown): string {
  const id = exportString(input, 'id', 64);
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(id)) throw new Error(invalidPlannerCopy);
  return id;
}

function exportHours(input: unknown): StudyHours {
  return validateStudyHours({ start: exportString(input, 'start', 5), end: exportString(input, 'end', 5) });
}

function exportArray<T extends { id: string }>(input: unknown, limit: number, copy: (row: unknown) => T): T[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > limit) throw new Error(invalidPlannerCopy);
  // IndexedDB returns structured clones, but still require own, complete fields.
  const rows: T[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < input.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, index);
    if (!descriptor || !('value' in descriptor)) throw new Error(invalidPlannerCopy);
    const row = copy(descriptor.value);
    if (ids.has(row.id)) throw new Error(invalidPlannerCopy);
    ids.add(row.id);
    rows.push(row);
  }
  return rows;
}

function normalizeSavedDeadline(row: unknown): DraftTask {
  const completed = exportField(row, 'completed');
  const snoozed = exportField(row, 'snoozedUntil');
  if (typeof completed !== 'boolean') throw new Error(invalidPlannerCopy);
  let snoozedUntil: string | null = null;
  if (snoozed !== null) {
    if (typeof snoozed !== 'string' || snoozed.length !== 10 || !isLocalDay(snoozed) || completed) {
      throw new Error(invalidPlannerCopy);
    }
    snoozedUntil = snoozed;
  }
  const title = exportString(row, 'title', 160);
  const subject = exportString(row, 'subject', 60);
  const details = validateDraftDetails({ title, subject, dueDate: exportString(row, 'dueDate', 10) });
  if (title !== details.title || subject !== details.subject) throw new Error(invalidPlannerCopy);
  return { id: exportId(row), ...details, completed, snoozedUntil };
}

function normalizeManualPlannerCopy(drafts: unknown, blocks: unknown, hours: unknown, names?: unknown) {
  try {
    const deadlines = exportArray(drafts, MAX_DRAFTS, normalizeSavedDeadline);
    const studyBlocks = exportArray(blocks, MAX_STUDY_BLOCKS, row => {
      const title = exportString(row, 'title', 160);
      const block = validateStudyBlock({ id: exportId(row), title, day: exportString(row, 'day', 10), ...exportHours(row) });
      if (block.title !== title) throw new Error(invalidPlannerCopy);
      return block;
    });
    const preferredStudyHours = hours === undefined ? null : exportHours(hours);
    const common = { kind: 'symind-manual-planner-copy', version: names === undefined ? 1 : 2, deadlines, studyBlocks,
      preferredStudyHours } as const;
    if (names === undefined) return { ...common, version: 1 } as const;
    const savedSubjects = checkedSavedSubjects(exportArray(names, MAX_SAVED_SUBJECTS,
      row => ({ id: exportId(row), name: exportString(row, 'name', MAX_SAVED_SUBJECT_NAME) })));
    return { ...common, version: 2, savedSubjects } as const;
  } catch { throw new Error(invalidPlannerCopy); }
}

function encodeManualPlannerCopy(copy: ReturnType<typeof normalizeManualPlannerCopy>): string {
  const json = JSON.stringify(copy, null, 2) + '\n';
  if (new TextEncoder().encode(json).byteLength > MAX_MANUAL_PLANNER_COPY_BYTES) throw new Error(invalidPlannerCopy);
  return json;
}

function plannerCopyFromKeys(drafts: unknown, blocks: unknown, hours: unknown, names?: unknown) {
  const copy = normalizeManualPlannerCopy(drafts, blocks, hours, names);
  return { json: encodeManualPlannerCopy(copy), deadlines: copy.deadlines.length, blocks: copy.studyBlocks.length,
    hasPreferredHours: copy.preferredStudyHours !== null,
    ...(copy.version === 2 ? { savedSubjectCount: copy.savedSubjects.length } : {}) };
}

function decodeManualPlannerCopy(bytes: Uint8Array) {
  const invalidFile = 'Choose an original, unedited Symind manual planner JSON copy of 512 KiB or less.';
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_MANUAL_PLANNER_COPY_BYTES) throw new Error(invalidFile);
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const row: unknown = JSON.parse(text);
    const version = exportField(row, 'version');
    if (exportField(row, 'kind') !== 'symind-manual-planner-copy' || (version !== 1 && version !== 2)) {
      throw new Error(invalidFile);
    }
    const hours = exportField(row, 'preferredStudyHours');
    const copy = normalizeManualPlannerCopy(exportField(row, 'deadlines'), exportField(row, 'studyBlocks'),
      hours === null ? undefined : hours, version === 2 ? exportField(row, 'savedSubjects') : undefined);
    // Field order, whitespace and escaping are from the matching writer. Exact
    // round trip also rejects extra keys, duplicate keys and edited files.
    if (encodeManualPlannerCopy(copy) !== text) throw new Error(invalidFile);
    return copy;
  } catch { throw new Error(invalidFile); }
}

const MAX_PLANNER_REVIEW_ROWS = 10;

function plannerCopyPreview(copy: ReturnType<typeof decodeManualPlannerCopy>, offset: number) {
  const end = offset + MAX_PLANNER_REVIEW_ROWS;
  return {
    deadlineCount: copy.deadlines.length,
    blockCount: copy.studyBlocks.length,
    deadlines: copy.deadlines.slice(offset, end).map(({ title, subject, dueDate, completed, snoozedUntil }) =>
      ({ title, subject, dueDate, completed, snoozedUntil })),
    blocks: copy.studyBlocks.slice(offset, end).map(({ title, day, start, end }) => ({ title, day, start, end })),
    preferredStudyHours: copy.preferredStudyHours ? { ...copy.preferredStudyHours } : null,
    ...(copy.version === 2 ? { savedSubjectNames: copy.savedSubjects.map(({ name }) => name) } : {}),
  };
}

export function inspectManualPlannerCopy(bytes: Uint8Array) {
  return plannerCopyPreview(decodeManualPlannerCopy(bytes), 0);
}

export function openManualPlannerRestoreReview(bytes: Uint8Array) {
  const copy = decodeManualPlannerCopy(bytes);
  const totalPages = Math.max(1, Math.ceil(Math.max(copy.deadlines.length, copy.studyBlocks.length) / MAX_PLANNER_REVIEW_ROWS));
  return {
    totalPages,
    page(index: number) {
      if (!Number.isInteger(index) || index < 0 || index >= totalPages) return null;
      const offset = index * MAX_PLANNER_REVIEW_ROWS;
      return { offset, copy: plannerCopyPreview(copy, offset) };
    },
  };
}

function prepareStudyWeekBatch(
  review: ReviewedStudyWeek, drafts: DraftTask[], hours: StudyHours | null, blocks: StudyBlock[],
): SaveStudyWeekResult {
  if (!Array.isArray(drafts) || drafts.length > MAX_DRAFTS || !Array.isArray(blocks) ||
      blocks.length > MAX_STUDY_BLOCKS || blocks.length !== review.existingBlocks.length ||
      !hours || hours.start !== review.hours.start || hours.end !== review.hours.end ||
      blocks.some((block, index) => {
        const expected = review.existingBlocks[index];
        return !expected || block.id !== expected.id || !sameBlockDetails(block, expected);
      })) return { kind: 'stale' };
  if (review.selected.length === 0 || review.selected.length > MAX_WEEK_DEADLINES ||
      review.sessions.length === 0 || review.sessions.length > review.selected.length) return { kind: 'invalid' };
  const byId = new Map(drafts.map(task => [task.id, task]));
  const expected = new Map(review.selected.map(task => [task.id, task]));
  if (byId.size !== drafts.length || expected.size !== review.selected.length ||
      review.selected.some(task => {
        const current = byId.get(task.id);
        return !current || current.completed || task.completed || current.snoozedUntil !== task.snoozedUntil ||
          !sameDraftDetails(current, task);
      })) return { kind: 'stale' };
  if (blocks.length + review.sessions.length > MAX_STUDY_BLOCKS) return { kind: 'capacity' };
  const blockIds = new Set(blocks.map(block => block.id));
  if (blockIds.size !== blocks.length) return { kind: 'stale' };
  const scheduledIds = new Set<string>();
  const result = [...blocks];
  try {
    for (const { deadlineId, block } of review.sessions) {
      const task = expected.get(deadlineId);
      const next = validateStudyBlock(block);
      if (!task || scheduledIds.has(deadlineId) || next.title !== task.title || next.day >= task.dueDate ||
          blockIds.has(next.id) || next.start < hours.start || next.end > hours.end ||
          overlappingStudyBlocks(next, result).length) return { kind: 'invalid' };
      scheduledIds.add(deadlineId);
      blockIds.add(next.id);
      result.push(next);
    }
  } catch { return { kind: 'invalid' }; }
  return { kind: 'added', blocks: result };
}

export type ManualRestoreDestination = { kind: 'empty' | 'occupied'; checkedAt: number };
const countManualPlannerKeys = (table: IDBObjectStore, includesSubjects: boolean) =>
  ['drafts', studyBlocksKey, studyHoursKey, ...(includesSubjects ? [subjectShelfKey] : [])].map(key => table.count(key));

type ManualPlannerRestore =
  | { kind: 'empty' }
  | { kind: 'occupied' | 'stale' }
  | { kind: 'restored'; copy: ReturnType<typeof decodeManualPlannerCopy> };

export function openDraftStore(factory: IDBFactory): Promise<{
  read: () => Promise<DraftTask[]>;
  readSavedSubjects: () => Promise<SavedSubject[]>;
  changeSavedSubjects: (change: SubjectShelfMutation, mayWrite: () => boolean) => Promise<SubjectShelfResult>;
  prepareManualCopy: (includeSubjects?: boolean) => Promise<ReturnType<typeof plannerCopyFromKeys>>;
  checkManualRestoreDestination: (includesSubjects?: boolean) => Promise<ManualRestoreDestination>;
  restoreManualCopy: (bytes: Uint8Array, mayWrite?: () => boolean) => Promise<ManualPlannerRestore>;
  readStudyBlocks: () => Promise<StudyBlock[]>;
  updateStudyBlocks: (change: StudyBlockChange) => Promise<StudyBlock[]>;
  appendStudyBlocksFromCopy: (reviewed: readonly StudyBlock[], mayWrite: () => boolean) => Promise<StudyBlock[]>;
  copyStudyBlock: (review: ReviewedStudyBlockCopy, mayWrite: () => boolean) => Promise<StudyBlock[]>;
  copyWeeklyStudyBlock: (review: ReviewedWeeklyStudyBlockCopy, mayWrite: () => boolean) => Promise<StudyBlock[]>;
  saveStudyWeek: (review: ReviewedStudyWeek, mayWrite: () => boolean) => Promise<SaveStudyWeekResult>;
  readStudyHours: () => Promise<StudyHours | null>;
  writeStudyHours: (value: StudyHours | null, expected: StudyHours | null, mayWrite: () => boolean) => Promise<StudyHoursWrite>;
  update: (change: DraftChange) => Promise<DraftTask[]>;
  appendDeadlinesFromCopy: (reviewed: readonly DraftInput[], mayWrite: () => boolean) => Promise<DraftTask[]>;
  removeReviewed: (reviewed: DraftTask, mayWrite: () => boolean) => Promise<DraftTask[]>;
  restoreRemoved: (reviewed: DraftTask, mayWrite: () => boolean) => Promise<DraftTask[]>;
  removeCompleted: (reviewed: readonly DraftTask[]) => Promise<DraftTask[]>;
  renameSubject: (review: ReviewedSubjectRename, mayWrite: () => boolean) => Promise<DraftTask[]>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const open = factory.open('symind-browser-drafts', 1);
    let blocked = false;
    open.onupgradeneeded = () => { open.result.createObjectStore('planner'); };
    open.onblocked = () => { blocked = true; reject(new Error('Close other Symind tabs and try again.')); };
    open.onerror = () => reject(new Error('Browser storage is unavailable.'));
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      function readSavedSubjects(): Promise<SavedSubject[]> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readonly');
          const request = tx.objectStore('planner').openCursor(subjectShelfKey);
          tx.oncomplete = () => {
            try { finish(request.result ? checkedSavedSubjects(request.result.value) : []); }
            catch { fail(new Error('Saved subject names are unavailable.')); }
          };
          tx.onabort = () => fail(new Error('Saved subject names are unavailable.'));
        });
      }
      async function changeSavedSubjects(change: SubjectShelfMutation, mayWrite: () => boolean): Promise<SubjectShelfResult> {
        const { kind, subject: { id, name } } = change;
        checkedSavedSubjects([{ id, name }]);
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readwrite');
          const table = tx.objectStore('planner');
          const request = table.openCursor(subjectShelfKey);
          let result: SubjectShelfResult = { kind: 'stale' };
          tx.oncomplete = () => finish(result);
          tx.onabort = () => fail(new Error('Could not change saved subject names.'));
          request.onsuccess = () => {
            try {
              if (!mayWrite()) return;
              const subjects = request.result ? checkedSavedSubjects(request.result.value) : [];
              if (kind === 'remember') {
                if (subjects.some(row => row.name === name)) { result = { kind: 'duplicate', subjects }; return; }
                if (subjects.length === MAX_SAVED_SUBJECTS) { result = { kind: 'full', subjects }; return; }
                if (subjects.some(row => row.id === id)) throw new Error('Duplicate local saved subject ID.');
                subjects.push({ id, name });
              } else {
                // A name forgotten and then re-saved elsewhere is a different record.
                const index = subjects.findIndex(row => row.id === id && row.name === name);
                if (index < 0) { result = { kind: 'changed', subjects }; return; }
                subjects.splice(index, 1);
              }
              if (subjects.length) table.put(subjects, subjectShelfKey);
              else table.delete(subjectShelfKey);
              result = { kind: 'saved', subjects };
            } catch { tx.abort(); }
          };
        });
      }
      function access(change?: DraftMutation): Promise<DraftTask[]> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', change ? 'readwrite' : 'readonly');
          const table = tx.objectStore('planner');
          // A present undefined value is corruption, not an empty destination.
          const destination = change?.kind === 'append-from-copy' ? table.openCursor('drafts') : null;
          const request = destination ?? table.get('drafts');
          let output: DraftTask[] = [];
          tx.oncomplete = () => finish(output);
          tx.onabort = () => fail(new Error('Could not finish using browser storage. Try refreshing.'));
          request.onsuccess = () => {
            const saved = destination ? destination.result ? destination.result.value : [] : request.result;
            const current: DraftTask[] = saved ?? [];
            try {
              if (change?.kind === 'rename-subject' && !change.mayWrite()) {
                throw new Error('The rename review is no longer current. Nothing was renamed.');
              }
              if (change?.kind === 'restore-removed' && !change.mayWrite()) {
                throw new Error('The undo is no longer current. Nothing was restored.');
              }
              if (change?.kind === 'remove-reviewed' && !change.mayWrite()) {
                throw new Error('The removal review is no longer current. Nothing was removed.');
              }
              if (change?.kind === 'append-from-copy' && !change.mayWrite()) {
                throw new Error('The deadline copy review is no longer current. Nothing was added.');
              }
              output = change?.kind === 'append-from-copy' ? appendReviewedCopy(saved, change.reviewed) :
                change?.kind === 'remove-reviewed' ? removeReviewedDeadline(current, change.reviewed) :
                change?.kind === 'restore-removed' ? restoreRemovedDeadline(request.result, change.reviewed) :
                change?.kind === 'remove-completed' ? removeReviewedCompleted(current, change.reviewed) :
                change?.kind === 'rename-subject' ? renameReviewedSubject(current, change) :
                change ? apply(current, change) : current;
              if (change && output !== current) table.put(output, 'drafts');
            } catch (error) {
              fail(error);
              tx.abort();
            }
          };
        });
      }
      function accessStudyBlocks(change?: StudyBlockMutation): Promise<StudyBlock[]> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', change ? 'readwrite' : 'readonly');
          const table = tx.objectStore('planner');
          const append = change?.kind === 'append-from-copy';
          const request = append ? table.openCursor(studyBlocksKey) : table.get(studyBlocksKey);
          let output: StudyBlock[] = [];
          tx.oncomplete = () => finish(output);
          tx.onabort = () => fail(new Error('Could not use study blocks in this browser.'));
          request.onsuccess = () => {
            const current: StudyBlock[] = append ? (request.result === null ? [] : request.result.value) : (request.result ?? []);
            try {
              if (change?.kind === 'append-from-copy' && !change.mayWrite()) {
                throw new Error('The study block copy review is no longer current. No blocks were added.');
              }
              if (change?.kind === 'remove' && !change.mayWrite()) {
                throw new Error('The removal review is no longer current. Nothing was removed.');
              }
              if (change?.kind === 'undo-remove' && !change.mayWrite()) {
                throw new Error('This study block undo is no longer current. Nothing was restored.');
              }
              if ((change?.kind === 'copy' || change?.kind === 'copy-weekly') && !change.mayWrite()) {
                throw new Error('The copy review is no longer current. Nothing was copied.');
              }
              output = change?.kind === 'copy' ? copyReviewedStudyBlock(current, change) :
                change?.kind === 'copy-weekly' ? copyReviewedWeeklyStudyBlock(current, change) :
                change?.kind === 'append-from-copy' ? appendStudyBlockCopies(current, change.reviewed) :
                change ? applyStudyBlockChange(current, change) : current;
              if (change && output !== current) table.put(output, studyBlocksKey);
            } catch (error) {
              fail(error);
              tx.abort();
            }
          };
        });
      }
      function saveStudyWeek(review: ReviewedStudyWeek, mayWrite: () => boolean): Promise<SaveStudyWeekResult> {
        // Own only bounded values, before awaiting IndexedDB or running the display guard.
        if (review.selected.length > MAX_WEEK_DEADLINES || review.sessions.length > MAX_WEEK_DEADLINES ||
            review.existingBlocks.length > MAX_STUDY_BLOCKS) return Promise.resolve({ kind: 'invalid' });
        const snapshot = {
          selected: review.selected.map(task => ({ ...task })), hours: { ...review.hours },
          existingBlocks: review.existingBlocks.map(block => ({ ...block })),
          sessions: review.sessions.map(({ deadlineId, block }) => ({ deadlineId, block: { ...block } })),
        };
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readwrite');
          const table = tx.objectStore('planner');
          const drafts = table.get('drafts'), hours = table.get(studyHoursKey), blocks = table.get(studyBlocksKey);
          let remaining = 3;
          let outcome: SaveStudyWeekResult = { kind: 'stale' };
          tx.oncomplete = () => finish(outcome);
          tx.onabort = () => fail(new Error('Could not add the reviewed study sessions.'));
          for (const request of [drafts, hours, blocks]) {
            request.onsuccess = () => {
              if (--remaining !== 0) return;
              try {
                outcome = prepareStudyWeekBatch(snapshot, drafts.result ?? [], storedStudyHours(hours.result), blocks.result ?? []);
                if (outcome.kind !== 'added') return;
                if (!mayWrite()) { outcome = { kind: 'stale' }; return; }
                table.put(outcome.blocks, studyBlocksKey);
              } catch { tx.abort(); }
            };
          }
        });
      }
      function prepareManualCopy(includeSubjects = false): Promise<ReturnType<typeof plannerCopyFromKeys>> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readonly');
          const table = tx.objectStore('planner');
          const drafts = table.get('drafts');
          const blocks = table.get(studyBlocksKey);
          const hours = table.get(studyHoursKey);
          const names = includeSubjects ? table.openCursor(subjectShelfKey) : null;
          tx.onabort = () => fail(new Error(invalidPlannerCopy));
          tx.oncomplete = () => {
            try {
              finish(plannerCopyFromKeys(drafts.result, blocks.result, hours.result,
                names ? names.result ? checkedSavedSubjects(names.result.value) : [] : undefined));
            }
            catch { fail(new Error(invalidPlannerCopy)); }
          };
        });
      }
      function checkManualRestoreDestination(includesSubjects = false): Promise<ManualRestoreDestination> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readonly');
          const checks = countManualPlannerKeys(tx.objectStore('planner'), includesSubjects);
          tx.onabort = () => fail(new Error('Could not check browser planner storage.'));
          tx.oncomplete = () => finish({
            kind: checks.some(check => check.result !== 0) ? 'occupied' : 'empty',
            checkedAt: Date.now(),
          });
        });
      }
      async function restoreManualCopy(bytes: Uint8Array, mayWrite = () => true): Promise<ManualPlannerRestore> {
        // Decode before opening the transaction. Nothing can write an unreviewed
        // field or use a mutable byte buffer after this synchronous decode.
        const copy = decodeManualPlannerCopy(bytes);
        const subjects = copy.version === 2 ? copy.savedSubjects : null;
        if (!copy.deadlines.length && !copy.studyBlocks.length && !copy.preferredStudyHours && !subjects?.length) {
          return { kind: 'empty' };
        }
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readwrite');
          const table = tx.objectStore('planner');
          const checks = countManualPlannerKeys(table, subjects !== null);
          let remaining = checks.length;
          let outcome: ManualPlannerRestore = { kind: 'occupied' };
          tx.onabort = () => fail(new Error('Could not finish local restore. Nothing was restored.'));
          tx.oncomplete = () => finish(outcome);
          for (const request of checks) {
            request.onsuccess = () => {
              remaining--;
              if (remaining !== 0 || checks.some(check => check.result !== 0)) return;
              try {
                if (!mayWrite()) { outcome = { kind: 'stale' }; return; }
                if (copy.deadlines.length) table.add(copy.deadlines, 'drafts');
                if (copy.studyBlocks.length) table.add(copy.studyBlocks, studyBlocksKey);
                if (copy.preferredStudyHours) table.add(copy.preferredStudyHours, studyHoursKey);
                if (subjects?.length) table.add(subjects, subjectShelfKey);
                outcome = { kind: 'restored', copy };
              } catch { tx.abort(); }
            };
          }
        });
      }
      function readStudyHours(): Promise<StudyHours | null> {
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readonly');
          const request = tx.objectStore('planner').get(studyHoursKey);
          tx.oncomplete = () => finish(storedStudyHours(request.result));
          tx.onabort = () => fail(new Error('Could not read preferred study hours from this browser.'));
        });
      }
      async function writeStudyHours(value: StudyHours | null, expected: StudyHours | null,
        mayWrite: () => boolean): Promise<StudyHoursWrite> {
        const hours = value === null ? null : validateStudyHours(value);
        const reviewed = expected === null ? null : validateStudyHours(expected);
        return new Promise((finish, fail) => {
          const tx = db.transaction('planner', 'readwrite');
          const table = tx.objectStore('planner');
          // A missing cursor proves absence; an existing key with an invalid value does not.
          const request = table.openCursor(studyHoursKey);
          let outcome: StudyHoursWrite = { kind: 'stale' };
          tx.oncomplete = () => finish(outcome);
          tx.onabort = () => fail(new Error('Could not save preferred study hours in this browser.'));
          request.onsuccess = () => {
            try {
              if (!mayWrite()) return;
              const cursor = request.result;
              const current = cursor === null ? null : storedStudyHours(cursor.value);
              if (cursor !== null && (!current || Object.keys(cursor.value).length !== 2 ||
                !Object.hasOwn(cursor.value, 'start') || !Object.hasOwn(cursor.value, 'end'))) {
                throw new Error('Could not verify the saved study hours. Nothing was changed.');
              }
              if (current?.start !== reviewed?.start || current?.end !== reviewed?.end) {
                outcome = { kind: 'changed', current };
                return;
              }
              if (current?.start !== hours?.start || current?.end !== hours?.end) {
                if (hours === null) table.delete(studyHoursKey);
                else table.put(hours, studyHoursKey);
              }
              outcome = { kind: 'saved' };
            } catch (error) {
              fail(error);
              tx.abort();
            }
          };
        });
      }
      resolve({
        readSavedSubjects, changeSavedSubjects,
        read: () => access(), update: change => access(change), prepareManualCopy, checkManualRestoreDestination, restoreManualCopy,
        appendDeadlinesFromCopy: async (reviewed, mayWrite) => {
          if (!Array.isArray(reviewed) || reviewed.length < 1 || reviewed.length > MAX_DEADLINES_FROM_COPY) {
            throw new Error('Choose between one and five deadlines. Nothing was added.');
          }
          const copied: DraftInput[] = [];
          for (const row of reviewed) {
            if (!row || typeof row.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(row.id) || typeof row.title !== 'string' ||
              typeof row.subject !== 'string' || typeof row.dueDate !== 'string') {
              throw new Error('The selected deadlines are invalid. Nothing was added.');
            }
            copied.push({ id: row.id, ...validateDraftDetails(row) });
          }
          return access({ kind: 'append-from-copy', reviewed: copied, mayWrite });
        },
        removeReviewed: (reviewed, mayWrite) => access({ kind: 'remove-reviewed', reviewed: { ...reviewed }, mayWrite }),
        restoreRemoved: (reviewed, mayWrite) => access({ kind: 'restore-removed', reviewed: { ...reviewed }, mayWrite }),
        removeCompleted: async reviewed => {
          if (reviewed.length === 0 || reviewed.length > MAX_DRAFTS) throw new Error(changedCompleted);
          return access({ kind: 'remove-completed', reviewed: reviewed.map(draft => ({ ...draft })) });
        },
        renameSubject: async ({ from, to, reviewed }, mayWrite) => {
          const destination = validateSubjectRename(from, to);
          if (reviewed.length === 0 || reviewed.length > MAX_DRAFTS) throw new Error(changedSubject);
          return access({
            kind: 'rename-subject', from, to: destination, reviewed: reviewed.map(draft => ({ ...draft })), mayWrite,
          });
        },
        readStudyBlocks: () => accessStudyBlocks(),
        appendStudyBlocksFromCopy: async (reviewed, mayWrite) => {
          if (!Array.isArray(reviewed) || !reviewed.length || reviewed.length > MAX_STUDY_BLOCKS_FROM_COPY) {
            throw new Error('Choose one to five study blocks. No blocks were added.');
          }
          return accessStudyBlocks({ kind: 'append-from-copy', reviewed: reviewed.map(validateStudyBlock), mayWrite });
        },
        updateStudyBlocks: change => accessStudyBlocks(change.kind === 'remove' || change.kind === 'undo-remove'
          ? { ...change, reviewed: { ...change.reviewed } } : change),
        copyStudyBlock: ({ source, day, id }, mayWrite) =>
          accessStudyBlocks({ kind: 'copy', source: { ...source }, day, id, mayWrite }),
        copyWeeklyStudyBlock: ({ source, targets }, mayWrite) => {
          const count = targets.length;
          if (count < 2 || count > MAX_WEEKLY_COPIES) {
            return Promise.reject(new Error('Choose between two and four weekly copies.'));
          }
          const copied: Pick<StudyBlock, 'day' | 'id'>[] = [];
          for (let index = 0; index < count; index++) {
            const target = targets[index];
            if (!target || typeof target.day !== 'string' || typeof target.id !== 'string') {
              return Promise.reject(new Error('The reviewed weekly dates are not valid. No weekly copies were added.'));
            }
            copied.push({ day: target.day, id: target.id });
          }
          return accessStudyBlocks({ kind: 'copy-weekly', source: { ...source }, targets: copied, mayWrite });
        },
        readStudyHours, writeStudyHours, saveStudyWeek, close: () => db.close(),
      });
    };
  });
}
