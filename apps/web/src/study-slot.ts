import type { CalendarPreviewItem } from '../../../packages/shared/src/calendar.ts';
import type { CanvasToday } from '../../../packages/shared/src/contracts.ts';
import { isLocalDay, localDay, MAX_DRAFTS, MAX_STUDY_BLOCKS, MAX_WEEK_DEADLINES, orderedStudyBlocks, tasksForView, validateStudyHours } from './planner-store.ts';
import type { DraftTask, ReviewedStudyWeek, StudyBlock, StudyHours } from './planner-store.ts';

type ProposedSlot = { kind: 'slot'; day: string; start: string; end: string };
type PrepareSlot = (slot: ProposedSlot) => 'prepared' | 'dirty' | 'unavailable';
type SlotFailure = { kind: 'no-fit' | 'invalid-date' | 'invalid-duration' | 'invalid-range' };
type SlotResult = ProposedSlot | SlotFailure;
export type CanvasStudyPreview = SlotResult | { kind: 'unavailable' };
type SlotChoices = { kind: 'choices'; slots: ProposedSlot[] } | SlotFailure;

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const wallTime = (minutes: number) =>
  String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');

// A local Date normalizes a skipped time and chooses the first instance of a
// repeated time. Verify the round trip and decline ambiguous endpoints.
export function checkedInstant(day: string, minute: number, nextDayOffset: number): number | null {
  const date = new Date(`${day}T${wallTime(minute)}:00`);
  const matches = (candidate: Date) => localDay(candidate) === day &&
    candidate.getHours() * 60 + candidate.getMinutes() === minute && candidate.getSeconds() === 0;
  if (!matches(date)) return null;
  const instant = date.getTime();
  const repeatMinutes = nextDayOffset - date.getTimezoneOffset();
  if (repeatMinutes > 0 && matches(new Date(instant + repeatMinutes * 60_000))) return null;
  return instant;
}

export type TemporaryCalendarConflict = StudyHours & { day: string; endDay?: string };
type TemporaryAllDayDates = Readonly<{ day: string; lastDay: string }>;
type WeeklyCalendarConflict = TemporaryCalendarConflict | TemporaryAllDayDates;
export type ReviewedCalendarExclusion = Readonly<{
  interval: WeeklyCalendarConflict; source: object; identity: object; isCurrent: (now: Date) => boolean;
}>;
export const MAX_WEEK_CALENDAR_EXCLUSIONS = 2;
type WeeklyConflicts = WeeklyCalendarConflict | readonly WeeklyCalendarConflict[];
const calendarConflicts = (value: WeeklyConflicts | undefined): readonly WeeklyCalendarConflict[] =>
  value ? 'day' in value ? [value] : value : [];

// Keep only local clock coordinates from the current, explicitly timed preview.
// Never carry file data, labels, UIDs or source links into the slot finder.
export function temporaryCalendarConflict(
  item: Pick<CalendarPreviewItem, 'kind' | 'when' | 'explicitUtcEnd' | 'explicitNamedEnd' | 'utcDurationEnd' | 'noAvailability'>,
  now: Date,
): TemporaryCalendarConflict | null {
  if (item.noAvailability || item.kind !== 'event' || item.when.kind !== 'instant' || !Number.isFinite(now.getTime())) return null;
  const zone = item.when.timeZone;
  if (item.explicitUtcEnd && item.utcDurationEnd) return null;
  const previewEnd = zone === 'UTC' ? item.explicitUtcEnd ?? item.utcDurationEnd :
    zone.includes('/') ? item.explicitNamedEnd : undefined;
  if (!previewEnd || previewEnd.timeZone !== zone) return null;
  const start = new Date(item.when.value);
  const end = new Date(previewEnd.value);
  if (![start, end].every(value => Number.isFinite(value.getTime()) && value.getSeconds() === 0 &&
      value.getMilliseconds() === 0) || end <= now || start >= end) return null;
  const day = localDay(start);
  const endDay = localDay(end);
  const overnight = day !== endDay;
  // A still-running overnight event may start yesterday. The slot scan
  // only considers today onward, so it uses just the remaining busy times.
  if (!isLocalDay(day) || !isLocalDay(endDay) || endDay > localDay(now, 6) ||
      (overnight && endDay !== localDay(start, 1))) return null;
  const first = start.getHours() * 60 + start.getMinutes();
  const last = end.getHours() * 60 + end.getMinutes();
  const nextOffset = (date: Date) => new Date(`${localDay(date, 1)}T12:00:00`).getTimezoneOffset();
  const elapsedMinutes = last - first + (overnight ? 1440 : 0);
  if (checkedInstant(day, first, nextOffset(start)) !== start.getTime() ||
      checkedInstant(endDay, last, nextOffset(end)) !== end.getTime() ||
      elapsedMinutes <= 0 || elapsedMinutes > 1440 ||
      end.getTime() - start.getTime() !== elapsedMinutes * 60_000) return null;
  if (overnight) {
    // Both halves must join at one real local midnight, without rounding
    // through a missing/repeated time or spanning a clock change.
    const midnight = checkedInstant(endDay, 0, nextOffset(end));
    if (midnight !== start.getTime() + (1440 - first) * 60_000 ||
        midnight !== end.getTime() - last * 60_000) return null;
  }
  return { day, start: wallTime(first), end: wallTime(last), ...(overnight ? { endDay } : {}) };
}

// Only exact all-day dates from an unsaved preview. The parser has already
// converted exclusive DTEND or the one-day default to the last included date.
export function temporaryAllDayDates(
  item: Pick<CalendarPreviewItem, 'kind' | 'when' | 'allDayLastDate' | 'noAvailability'>, now: Date,
): TemporaryAllDayDates | null {
  const lastDay = item.allDayLastDate;
  if (item.noAvailability || item.kind !== 'event' || item.when.kind !== 'date' || !lastDay ||
      !Number.isFinite(now.getTime()) || !isLocalDay(item.when.value) || !isLocalDay(lastDay)) return null;
  const day = item.when.value;
  const starts = new Date(day + 'T12:00:00');
  if (localDay(starts) !== day || lastDay < day || lastDay > localDay(starts, 6) ||
      lastDay < localDay(now) || lastDay > localDay(now, 6)) return null;
  return { day, lastDay };
}

type ExactSlotWindow = Readonly<{ notBefore: number; before: number }>;

function firstValidGap(
  day: string, start: number, end: number, duration: number, nextDayOffset: number, exact?: ExactSlotWindow,
): ProposedSlot | null {
  // Preferred hours bound this to at most one day's minutes. Advance only
  // inside the same free gap, never across a stored block.
  for (let minute = start; minute + duration <= end; minute++) {
    const last = minute + duration;
    const actualStart = checkedInstant(day, minute, nextDayOffset);
    if (actualStart === null) continue;
    const actualEnd = checkedInstant(day, last, nextDayOffset);
    if (actualEnd !== null && actualEnd - actualStart === duration * 60_000 &&
        (!exact || (actualStart >= exact.notBefore && actualEnd < exact.before))) {
      return { kind: 'slot', day, start: wallTime(minute), end: wallTime(last) };
    }
  }
  return null;
}

function scanStudySlots(
  hours: StudyHours, blocks: readonly StudyBlock[], duration: number, byDate: string, now: Date,
  skipDay: string, fromDate: string, limit: 1 | 3, availability?: ReadonlyMap<string, StudyHours>,
  conflicts: readonly WeeklyCalendarConflict[] = [], exact?: ExactSlotWindow,
): SlotChoices {
  if (!Number.isInteger(duration) || duration < 5 || duration > 120) return { kind: 'invalid-duration' };
  if (byDate !== '' && !isLocalDay(byDate)) return { kind: 'invalid-date' };
  if (fromDate !== '' && (!isLocalDay(fromDate) || fromDate < localDay(now) ||
      fromDate > localDay(now, 6) || (byDate !== '' && fromDate > byDate))) return { kind: 'invalid-range' };
  const ordered = orderedStudyBlocks(blocks);
  const slots: ProposedSlot[] = [];
  const fillGap = (day: string, start: number, end: number, nextDayOffset: number) => {
    // Advance by a full session, not one minute, so options offer distinct time windows.
    while (slots.length < limit) {
      const slot = firstValidGap(day, start, end, duration, nextDayOffset, exact);
      if (!slot) return false;
      slots.push(slot);
      start = minutesOf(slot.end);
    }
    return true;
  };
  // Compare manual blocks in local wall time. Never start in a partially elapsed minute.
  const currentMinute = now.getHours() * 60 + now.getMinutes() +
    (now.getSeconds() !== 0 || now.getMilliseconds() !== 0 ? 1 : 0);

  for (let offset = 0; offset < 7; offset++) {
    const day = localDay(now, offset);
    if (byDate && day > byDate) break;
    if (day === skipDay || day < fromDate ||
        conflicts.some(value => 'lastDay' in value && day >= value.day && day <= value.lastDay)) continue;
    const daily = availability?.get(day) ?? hours;
    const opens = minutesOf(daily.start);
    const closes = minutesOf(daily.end);
    const nextDayOffset = new Date(`${localDay(now, offset + 1)}T12:00:00`).getTimezoneOffset();
    let cursor = offset === 0 ? Math.max(opens, currentMinute) : opens;
    // 24:00 is only an internal end boundary for the first half of
    // an overnight event. It is never a writable study block time.
    const avoided = conflicts.flatMap(conflict => {
      if ('lastDay' in conflict) return [];
      return conflict.day === day
        ? [{ day, start: conflict.start, end: conflict.endDay ? '24:00' : conflict.end }]
        : conflict.endDay === day ? [{ day, start: '00:00', end: conflict.end }] : [];
    });
    const intervals = avoided.length ? [...ordered.filter(block => block.day === day), ...avoided]
      .sort((one, two) => minutesOf(one.start) - minutesOf(two.start)) : ordered;
    for (const block of intervals) {
      if (block.day !== day) continue;
      const end = minutesOf(block.end);
      if (end <= cursor) continue;
      // Half-open intervals: a suggestion may end exactly as a saved block begins.
      if (fillGap(day, cursor, Math.min(closes, minutesOf(block.start)), nextDayOffset)) return { kind: 'choices', slots };
      cursor = end;
      if (cursor >= closes) break;
    }
    if (fillGap(day, cursor, closes, nextDayOffset)) return { kind: 'choices', slots };
  }
  return slots.length ? { kind: 'choices', slots } : { kind: 'no-fit' };
}

// A date-only source says nothing about availability on its due day.
export function previewCanvasDateStudySlot(
  hours: StudyHours, blocks: readonly StudyBlock[], due: string, now: Date,
): SlotResult {
  if (!isLocalDay(due) || !Number.isFinite(now.getTime())) return { kind: 'invalid-date' };
  if (due > localDay(now, 7)) return { kind: 'invalid-range' };
  const last = Array.from({ length: 7 }, (_, index) => localDay(now, index)).findLast(day => day < due);
  if (!last) return { kind: 'no-fit' };
  const result = scanStudySlots(hours, blocks, 25, last, now, '', '', 1);
  return result.kind === 'choices' ? result.slots[0] ?? { kind: 'no-fit' } : result;
}

// Unlike a date-only source, a trusted exact Canvas instant can bound a
// same-day slot. Compare real timestamps; a wall-clock cutoff would get
// repeated hours and fractional-minute deadlines wrong.
export function previewCanvasTimedStudySlot(
  hours: StudyHours, blocks: readonly StudyBlock[], due: number, now: Date,
): SlotResult {
  const deadline = new Date(due);
  const notBefore = now.getTime();
  if (!Number.isFinite(deadline.getTime()) || !Number.isFinite(notBefore)) return { kind: 'invalid-date' };
  const dueDay = localDay(deadline);
  if (!isLocalDay(dueDay)) return { kind: 'invalid-date' };
  if (due <= notBefore) return { kind: 'no-fit' };
  if (dueDay > localDay(now, 7)) return { kind: 'invalid-range' };
  const result = scanStudySlots(hours, blocks, 25, dueDay, now, '', '', 1, undefined, [],
    { notBefore, before: due });
  return result.kind === 'choices' ? result.slots[0] ?? { kind: 'no-fit' } : result;
}

export function findStudySlot(
  hours: StudyHours, blocks: readonly StudyBlock[], duration: number, byDate: string, now: Date, skipDay = '', fromDate = '',
): SlotResult {
  const result = scanStudySlots(hours, blocks, duration, byDate, now, skipDay, fromDate, 1);
  return result.kind === 'choices' ? result.slots[0] ?? { kind: 'no-fit' } : result;
}

export function compareStudySlots(
  hours: StudyHours, blocks: readonly StudyBlock[], duration: number, byDate: string, now: Date, fromDate = '',
  conflict?: TemporaryCalendarConflict,
): SlotChoices {
  return scanStudySlots(hours, blocks, duration, byDate, now, '', fromDate, 3, undefined, conflict ? [conflict] : []);
}

export function previewPrepSessions(
  hours: StudyHours, blocks: readonly StudyBlock[], dueDate: string, duration: number, requested: number, now: Date,
) {
  if (!isLocalDay(dueDate) || !Number.isInteger(duration) || duration < 5 || duration > 120 ||
      !Number.isInteger(requested) || requested < 1 || requested > 3) return null;
  const slots: ProposedSlot[] = [];
  const examinedDays = new Set<string>();
  for (let offset = 0; offset < 7 && slots.length < requested; offset++) {
    const day = localDay(now, offset);
    if (day >= dueDate) break;
    if (examinedDays.has(day)) continue;
    examinedDays.add(day);
    // Give the existing DST-safe finder only this one date. Never use the
    // deadline date: the manual record has no time of day.
    const start = offset === 0 ? now : new Date(`${day}T00:00:00`);
    const result = findStudySlot(hours, blocks, duration, day, start);
    if (result.kind === 'slot' && result.day === day) slots.push(result);
  }
  return { slots, shortfall: requested - slots.length };
}

const foldWeekSearch = (text: string) => text.normalize('NFC').toLowerCase().normalize('NFC');

export function weeklyDeadlineMatches(
  task: Pick<DraftTask, 'title' | 'subject'>, query: string | null, subject: string | null,
): boolean {
  return (subject === null || task.subject === subject) && query !== null &&
    (foldWeekSearch(task.title).includes(query) || foldWeekSearch(task.subject).includes(query));
}

function weeklyCandidates(tasks: readonly DraftTask[], now: Date): DraftTask[] {
  if (tasks.length > MAX_DRAFTS || !Number.isFinite(now.getTime())) return [];
  const today = localDay(now);
  const last = localDay(now, 6);
  return tasks.filter(task => !task.completed && (!task.snoozedUntil || task.snoozedUntil <= today) &&
    isLocalDay(task.dueDate) && task.dueDate > today && task.dueDate <= last)
    .sort((a, b) => a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 :
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

type EffortOverride = { deadlineId: string; minutes: number };
type Availability = StudyHours & { day: string };
const availableHours = (entries: readonly Availability[], hours: StudyHours, dates: readonly string[], skipDay: string) => {
  if (entries.length > 3) return null;
  const result = new Map<string, StudyHours>();
  for (const { day, start, end } of entries) {
    if (!dates.includes(day) || day === skipDay || result.has(day)) return null;
    try {
      const window = validateStudyHours({ start, end });
      if (window.start < hours.start || window.end > hours.end ||
          (window.start === hours.start && window.end === hours.end)) return null;
      result.set(day, window);
    } catch { return null; }
  }
  return result;
};
const weeklySlot = (hours: StudyHours, blocks: readonly StudyBlock[], minutes: number, by: string,
  now: Date, skipDay: string, availability: ReadonlyMap<string, StudyHours>, conflicts?: readonly WeeklyCalendarConflict[]) => {
  const slots = scanStudySlots(hours, blocks, minutes, by, now, skipDay, '', 1, availability, conflicts);
  return slots.kind === 'choices' ? slots.slots[0] ?? null : null;
};
const validEffort = (minutes: number) => Number.isInteger(minutes) && minutes >= 5 && minutes <= 120;

export function previewManualStudyWeek(
  tasks: readonly DraftTask[], selectedIds: readonly string[], hours: StudyHours,
  blocks: readonly StudyBlock[], duration: number, now: Date, skipDay = '', effort: readonly EffortOverride[] = [],
  availability: readonly Availability[] = [], conflict?: WeeklyConflicts,
) {
  const conflicts = calendarConflicts(conflict);
  if (conflicts.length > MAX_WEEK_CALENDAR_EXCLUSIONS) return null;
  if (selectedIds.length === 0 || selectedIds.length > MAX_WEEK_DEADLINES || effort.length > selectedIds.length ||
      !validEffort(duration) || blocks.length > MAX_STUDY_BLOCKS) return null;
  const chosen = new Set(selectedIds);
  if (chosen.size !== selectedIds.length) return null;
  const durations = new Map<string, number>();
  for (const { deadlineId, minutes } of effort) {
    if (!chosen.has(deadlineId) || durations.has(deadlineId) || !validEffort(minutes)) return null;
    durations.set(deadlineId, minutes);
  }
  const selected = weeklyCandidates(tasks, now).filter(task => chosen.has(task.id));
  if (selected.length !== chosen.size || new Set(selected.map(task => task.id)).size !== chosen.size) return null;

  const dates = Array.from({ length: 7 }, (_, offset) => localDay(now, offset));
  if (skipDay && !dates.includes(skipDay)) return null;
  const available = availableHours(availability, hours, dates, skipDay);
  if (!available) return null;
  const reserved = [...blocks];
  return selected.map((task, index) => {
    // A deadline has only a date. Never assume any time is free on its due day.
    const lastBeforeDue = dates.findLast(date => date < task.dueDate);
    const minutes = durations.get(task.id) ?? duration;
    const slot = lastBeforeDue ? weeklySlot(hours, reserved, minutes, lastBeforeDue, now, skipDay, available, conflicts) : null;
    if (slot) {
      // Temporary busy intervals only. These are never offered as saved blocks.
      reserved.push({ id: `weekly-preview-${index}`, title: '', day: slot.day, start: slot.start, end: slot.end });
    }
    return { task, slot };
  });
}

type CanvasWeekDeadlines = CanvasToday['deadlines'];
type CanvasWeekCandidate = {
  title: string; dueDate: string; dueValue: string; cutoff: number | null; href: string; order: number;
};
export type CanvasWeekPreview = { kind: 'unavailable' | 'insufficient' } |
  { kind: 'plan'; rows: { candidate: CanvasWeekCandidate; slot: ProposedSlot | null }[]; expiresAt: number };

export function canvasWeekCandidates(deadlines: CanvasWeekDeadlines, now: Date): CanvasWeekCandidate[] {
  if (!Number.isFinite(now.getTime()) || deadlines.length > MAX_DRAFTS) return [];
  const hrefs = deadlines.map(({ sourceUrl }) => {
    if (!sourceUrl || !URL.canParse(sourceUrl)) return null;
    const url = new URL(sourceUrl);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  });
  const counts = new Map<string, number>();
  for (const href of hrefs) if (href) counts.set(href, (counts.get(href) ?? 0) + 1);
  const today = localDay(now);
  const last = localDay(now, 6);
  return deadlines.flatMap<CanvasWeekCandidate>(({ title, due }, order) => {
    const href = hrefs[order];
    if (!href || counts.get(href) !== 1 || !title.trim() || title.length > 160 || /\p{Cc}/u.test(title)) return [];
    const dueValue = due.value;
    if (due.kind === 'date') {
      return isLocalDay(dueValue) && dueValue > today && dueValue <= last
        ? [{ title, dueDate: dueValue, dueValue, cutoff: null, href, order }] : [];
    }
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(dueValue)) return [];
    const cutoff = Date.parse(dueValue);
    if (!Number.isFinite(cutoff) || cutoff <= now.getTime() || new Date(cutoff).toISOString() !==
        (dueValue.length === 20 ? dueValue.slice(0, -1) + '.000Z' : dueValue)) return [];
    const dueDate = localDay(new Date(cutoff));
    return dueDate >= today && dueDate <= last ? [{ title, dueDate, dueValue, cutoff, href, order }] : [];
  }).sort((a, b) => a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 :
    Number(a.cutoff !== null) - Number(b.cutoff !== null) ||
    (a.cutoff ?? 0) - (b.cutoff ?? 0) || a.order - b.order)
    .slice(0, MAX_WEEK_DEADLINES);
}

export function previewCanvasStudyWeek(
  deadlines: CanvasWeekDeadlines, hours: StudyHours, blocks: readonly StudyBlock[], now: Date,
  exclusion?: WeeklyConflicts,
): CanvasWeekPreview {
  const conflicts = calendarConflicts(exclusion);
  if (conflicts.length > MAX_WEEK_CALENDAR_EXCLUSIONS) return { kind: 'unavailable' };
  const candidates = canvasWeekCandidates(deadlines, now);
  if (candidates.length < 2) return { kind: 'insufficient' };
  if (blocks.length > MAX_STUDY_BLOCKS) return { kind: 'unavailable' };
  // Weekly results expire as the first session starts. Even at an exact
  // minute, do not produce a result that has already reached that boundary.
  const afterNow = new Date(now.getTime() + 1);
  const today = localDay(now);
  if (localDay(afterNow) !== today) return { kind: 'unavailable' };
  const availableDates = Array.from({ length: 7 }, (_, offset) => localDay(now, offset));
  const reserved = [...blocks];
  const rows = candidates.map((candidate, index) => {
    const { dueDate, cutoff } = candidate;
    const last = cutoff === null ? availableDates.findLast(date => date < dueDate) : dueDate;
    const choices = last ? scanStudySlots(hours, reserved, 25, last, afterNow, '', '', 1, undefined, conflicts,
      cutoff === null ? undefined : { notBefore: afterNow.getTime(), before: cutoff }) : null;
    const slot = choices?.kind === 'choices' ? choices.slots[0] ?? null : null;
    if (slot) {
      // Reserve the display-only session for this scan, never in the planner.
      reserved.push({ id: `canvas-week-${index}`, title: '', day: slot.day, start: slot.start, end: slot.end });
    }
    return { candidate, slot };
  });
  const tomorrow = localDay(now, 1);
  const nextDayOffset = new Date(`${tomorrow}T12:00:00`).getTimezoneOffset();
  let expiresAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  for (const { candidate, slot } of rows) {
    if (candidate.cutoff !== null) expiresAt = Math.min(expiresAt, candidate.cutoff);
    if (slot?.day !== today) continue;
    const start = checkedInstant(today, minutesOf(slot.start), nextDayOffset);
    if (start === null || start <= now.getTime()) return { kind: 'unavailable' };
    expiresAt = Math.min(expiresAt, start);
  }
  return { kind: 'plan', rows, expiresAt };
}

type ManualWeekPlan = NonNullable<ReturnType<typeof previewManualStudyWeek>>;
type WeekSnapshot = {
  plan: ManualWeekPlan; hours: StudyHours; blocks: StudyBlock[]; duration: number; skipDay: string; effort: EffortOverride[];
  availability: Availability[];
  exclusions: readonly ReviewedCalendarExclusion[];
};
type WeeklySelection = { snapshot: WeekSnapshot; kept: readonly string[] };
type SaveWeek = (review: ReviewedStudyWeek, mayWrite: () => boolean) =>
  Promise<'added' | 'stale' | 'capacity' | 'invalid' | 'blocked' | 'failed'>;

export function manualWeekIsCurrent(
  plan: ManualWeekPlan, hours: StudyHours, blocks: readonly StudyBlock[], duration: number,
  now: Date, skipDay = '', effort: readonly EffortOverride[] = [], availability: readonly Availability[] = [],
  conflict?: WeeklyConflicts,
): boolean {
  const tasks = plan.map(row => row.task);
  const recalculated = previewManualStudyWeek(tasks, tasks.map(task => task.id), hours, blocks, duration,
    now, skipDay, effort, availability, conflict);
  return Boolean(recalculated?.length === plan.length && plan.every(({ task, slot }, index) => {
    const current = recalculated[index];
    if (current?.task.id !== task.id) return false;
    const suggestion = current.slot;
    if (!slot || !suggestion) return slot === suggestion;
    return slot.day === suggestion.day && slot.start === suggestion.start && slot.end === suggestion.end;
  }));
}

type WeeklyShortfall = 'skipped-date' | 'earlier-suggestions' | 'saved-blocks' | 'shorter-hours' | 'calendar-exclusion' | 'no-valid-time';

// Compare one reviewed rule at a time. Never offer the counterfactual slot as a suggestion.
export function explainManualWeekShortfalls(
  plan: ManualWeekPlan, hours: StudyHours, blocks: readonly StudyBlock[], duration: number,
  now: Date, skipDay = '', effort: readonly EffortOverride[] = [], availability: readonly Availability[] = [],
  conflict?: WeeklyConflicts,
): { deadlineId: string; reason: WeeklyShortfall }[] {
  const conflicts = calendarConflicts(conflict);
  if (conflicts.length > MAX_WEEK_CALENDAR_EXCLUSIONS) return [];
  if (plan.length > MAX_WEEK_DEADLINES || blocks.length > MAX_STUDY_BLOCKS || effort.length > MAX_WEEK_DEADLINES) return [];
  const dates = Array.from({ length: 7 }, (_, offset) => localDay(now, offset));
  const available = availableHours(availability, hours, dates, skipDay);
  if (!available) return [];
  const earlier: StudyBlock[] = [];
  const notes: { deadlineId: string; reason: WeeklyShortfall }[] = [];
  for (const { task, slot } of plan) {
    if (slot) {
      earlier.push({ id: `weekly-explanation-${earlier.length}`, title: '', day: slot.day, start: slot.start, end: slot.end });
      continue;
    }
    const by = dates.findLast(date => date < task.dueDate);
    const minutes = effort.find(entry => entry.deadlineId === task.id)?.minutes ?? duration;
    const fits = (withBlocks: readonly StudyBlock[], skipped: string, windows = available) =>
      by !== undefined && weeklySlot(hours, withBlocks, minutes, by, now, skipped, windows, conflicts) !== null;
    let reason: WeeklyShortfall = 'no-valid-time';
    if (skipDay && skipDay < task.dueDate && fits([...blocks, ...earlier], '')) reason = 'skipped-date';
    else if (earlier.length && fits(blocks, skipDay)) reason = 'earlier-suggestions';
    else if (blocks.length && fits(earlier, skipDay)) reason = 'saved-blocks';
    else if (availability.length && fits([...blocks, ...earlier], skipDay, new Map())) reason = 'shorter-hours';
    else if (conflicts.length && by !== undefined && weeklySlot(hours, [...blocks, ...earlier], minutes, by, now, skipDay, available)) {
      reason = 'calendar-exclusion';
    }
    notes.push({ deadlineId: task.id, reason });
  }
  return notes;
}

type SavedWeekCalendar = { file: string; timeZone: string; isCurrent: () => boolean };
export function wireManualStudyWeek(panel: HTMLElement, save: SaveWeek, findSavedBlock: (block: StudyBlock) => string,
  prepareSavedCalendar: (blocks: readonly StudyBlock[]) => SavedWeekCalendar | null) {
  const form = panel.querySelector<HTMLFormElement>('#manual-week-form');
  const fieldset = form?.querySelector('fieldset');
  const choices = form?.querySelector<HTMLElement>('#manual-week-choices');
  const search = panel.querySelector<HTMLInputElement>('#manual-week-search');
  const clearSearch = panel.querySelector<HTMLButtonElement>('#manual-week-search-clear');
  const searchStatus = panel.querySelector<HTMLElement>('#manual-week-search-status');
  const duration = form?.querySelector<HTMLInputElement>('#manual-week-minutes');
  const skipDate = form?.querySelector<HTMLSelectElement>('#manual-week-skip-date');
  const effortGroup = form?.querySelector<HTMLElement>('#manual-week-effort');
  const effortList = effortGroup?.querySelector<HTMLElement>('#manual-week-effort-list');
  const availabilityDetails = form?.querySelector<HTMLDetailsElement>('#manual-week-availability');
  const availabilityFields = [...(availabilityDetails?.querySelectorAll('[data-week-availability]') ?? [])].flatMap(row => {
    const day = row.querySelector<HTMLSelectElement>('[name=availability-date]');
    const start = row.querySelector<HTMLInputElement>('[name=availability-start]');
    const end = row.querySelector<HTMLInputElement>('[name=availability-end]');
    return day && start && end ? [{ day, start, end }] : [];
  });
  const status = panel.querySelector<HTMLElement>('#manual-week-status');
  const results = panel.querySelector<HTMLElement>('#manual-week-results');
  const explain = panel.querySelector<HTMLButtonElement>('#manual-week-explain');
  const explanation = panel.querySelector<HTMLElement>('#manual-week-explanation');
  const explanationHeading = explanation?.querySelector<HTMLElement>('#manual-week-explanation-heading');
  const explanationRows = explanation?.querySelector<HTMLElement>('#manual-week-explanation-rows');
  const openReview = panel.querySelector<HTMLButtonElement>('#manual-week-review-open');
  const reviewPanel = panel.querySelector<HTMLElement>('#manual-week-review');
  const reviewScope = panel.querySelector<HTMLElement>('#manual-week-review-scope');
  const reviewRows = panel.querySelector<HTMLElement>('#manual-week-review-rows');
  const cancel = panel.querySelector<HTMLButtonElement>('#manual-week-review-cancel');
  const confirm = panel.querySelector<HTMLButtonElement>('#manual-week-review-confirm');
  const shortcut = panel.querySelector<HTMLElement>('#desk-weekly-review');
  const shortcutCount = panel.querySelector<HTMLElement>('#desk-weekly-review-count');
  const resume = panel.querySelector<HTMLButtonElement>('#desk-weekly-review-resume');
  if (!form || !fieldset || !choices || !search || !clearSearch || !searchStatus ||
      !duration || !skipDate || !effortGroup || !effortList || !availabilityDetails || availabilityFields.length !== 3 || !status || !results ||
      !explain || !explanation || !explanationHeading || !explanationRows || !openReview || !reviewPanel || !reviewScope ||
      !reviewRows || !cancel || !confirm || !shortcut || !shortcutCount || !resume) return null;

  const clearSelected = document.createElement('button');
  clearSelected.type = 'button';
  clearSelected.textContent = 'Clear selected deadlines';
  clearSelected.setAttribute('aria-controls', `${choices.id} ${results.id}`);
  clearSelected.disabled = true;
  clearSearch.after(' ', clearSelected);
  const subjectControls = document.createElement('div');
  const subjectStatus = document.createElement('p');
  subjectStatus.setAttribute('role', 'status');
  subjectStatus.id = 'manual-week-subject-status';
  const clearSubject = document.createElement('button');
  clearSubject.type = 'button';
  clearSubject.textContent = 'Show all subjects in weekly planner';
  clearSubject.setAttribute('aria-controls', choices.id);
  subjectControls.append(subjectStatus, clearSubject);
  subjectControls.hidden = true;
  clearSelected.after(subjectControls);

  let tasks: DraftTask[] | undefined;
  let hours: StudyHours | null | undefined;
  let blocks: StudyBlock[] | undefined;
  let failed = false;
  const keptStatus = document.createElement('p');
  keptStatus.id = 'manual-week-kept-status';
  keptStatus.setAttribute('role', 'status');
  keptStatus.hidden = true;
  results.after(keptStatus);
  const savedList = document.createElement('ul');
  savedList.id = 'manual-week-saved-sessions';
  savedList.setAttribute('aria-label', 'Study sessions just saved in this browser');
  savedList.hidden = true;
  const savedStatus = document.createElement('p');
  savedStatus.id = 'manual-week-saved-status';
  savedStatus.setAttribute('role', 'status');
  const calendarActions = document.createElement('div');
  calendarActions.className = 'draft-controls';
  calendarActions.hidden = true;
  const prepareCalendar = document.createElement('button');
  prepareCalendar.type = 'button';
  prepareCalendar.textContent = 'Prepare saved sessions calendar file';
  prepareCalendar.setAttribute('aria-describedby', savedStatus.id);
  const downloadCalendar = document.createElement('a');
  downloadCalendar.id = 'manual-week-calendar-download';
  downloadCalendar.textContent = 'Download saved sessions calendar file';
  downloadCalendar.setAttribute('aria-describedby', savedStatus.id);
  const discardCalendar = document.createElement('button');
  discardCalendar.type = 'button';
  discardCalendar.textContent = 'Discard saved sessions calendar file';
  calendarActions.append(prepareCalendar, downloadCalendar, discardCalendar);
  keptStatus.after(savedList, calendarActions, savedStatus);
  let savedSessions: readonly StudyBlock[] = [];
  let calendarFile: { url: string; calendar: SavedWeekCalendar } | null = null;
  const clearCalendarFile = () => {
    if (calendarFile) URL.revokeObjectURL(calendarFile.url);
    calendarFile = null;
    downloadCalendar.removeAttribute('href');
    downloadCalendar.removeAttribute('download');
    downloadCalendar.hidden = discardCalendar.hidden = true;
  };
  clearCalendarFile();
  const clearSaved = () => {
    clearCalendarFile();
    savedSessions = [];
    calendarActions.hidden = true;
    savedList.hidden = true;
    savedList.replaceChildren();
    savedStatus.textContent = '';
  };
  const exportReady = (control: HTMLElement) =>
    !panel.hidden && !pending && document.visibilityState === 'visible' &&
    panel.contains(control) && !control.closest('[hidden], [inert]') && savedSessions.length > 0 &&
    savedSessions.every(saved => {
      const matches = blocks?.filter(value => value.id === saved.id);
      const current = matches?.[0];
      return matches?.length === 1 && current !== undefined && current.title === saved.title && current.day === saved.day &&
        current.start === saved.start && current.end === saved.end;
    });
  prepareCalendar.addEventListener('click', event => {
    if (!event.isTrusted || !exportReady(prepareCalendar)) return;
    clearCalendarFile();
    try {
      const calendar = prepareSavedCalendar(savedSessions);
      if (!calendar) {
        savedStatus.textContent = 'Could not verify every saved time in this device time zone. No file was prepared.';
        return;
      }
      const url = URL.createObjectURL(new Blob([calendar.file], { type: 'text/calendar;charset=utf-8' }));
      calendarFile = { url, calendar };
      downloadCalendar.href = url;
      downloadCalendar.download = 'symind-saved-study-sessions.ics';
      downloadCalendar.hidden = discardCalendar.hidden = false;
      savedStatus.textContent = `Prepared ${savedSessions.length} saved study session(s) using ${calendar.timeZone}. ` +
        'Review the sessions above before downloading. No calendar was changed. ' +
        'This file does not sync with your calendar. Importing it again can create duplicate events.';
    } catch {
      savedStatus.textContent = 'Could not prepare the saved sessions calendar file. No calendar was changed.';
    }
  });
  downloadCalendar.addEventListener('click', event => {
    if (!event.isTrusted) { event.preventDefault(); return; }
    if (exportReady(downloadCalendar) && calendarFile?.calendar.isCurrent()) return;
    event.preventDefault();
    clearCalendarFile();
    if (!calendarActions.hidden && !panel.hidden) {
      savedStatus.textContent = 'The saved sessions or device time zone changed. Prepare a new file before downloading.';
      prepareCalendar.focus();
    }
  });
  discardCalendar.addEventListener('click', event => {
    if (!event.isTrusted || !calendarFile || !panel.contains(discardCalendar) ||
        discardCalendar.closest('[hidden], [inert]')) return;
    clearCalendarFile();
    savedStatus.textContent = 'Prepared calendar file discarded. Saved sessions are unchanged.';
    prepareCalendar.focus();
  });
  const exclusionNotice = document.createElement('div');
  exclusionNotice.hidden = true;
  const exclusionText = document.createElement('p');
  exclusionText.setAttribute('role', 'status');
  const exclusionButtons = document.createElement('div');
  exclusionNotice.append(exclusionText, exclusionButtons);
  form.before(exclusionNotice);
  let exclusions: readonly ReviewedCalendarExclusion[] = [];
  const describeExclusion = (value: ReviewedCalendarExclusion) => {
    if ('lastDay' in value.interval) {
      const { day, lastDay } = value.interval;
      const dates = day === lastDay ? day : `${day} through ${lastDay}`;
      return ` Temporary calendar exclusion (not saved): ${dates} (all day).`;
    }
    const { day, start, end, endDay } = value.interval;
    return endDay ? ` Temporary calendar exclusion (not saved): ${day} ${start} through ${endDay} ${end} local time.` :
      ` Temporary calendar exclusion (not saved): ${day} · ${start}–${end} local time.`;
  };
  const describeExclusions = (values: readonly ReviewedCalendarExclusion[]) => values.map(describeExclusion).join('');
  const intervalsFor = (values: readonly ReviewedCalendarExclusion[]) => values.map(({ interval }) => interval);
  let shown: WeekSnapshot | null = null;
  let reviewed: WeeklySelection | null = null;
  let keepRows: { row: HTMLLIElement; input: HTMLInputElement; deadlineId: string }[] = [];
  const keptIds = () => keepRows.filter(({ row, input }) =>
    row.parentElement === results && row.contains(input) && input.checked).map(({ deadlineId }) => deadlineId);
  let pending: object | null = null;
  let dateWindowStart = '';
  const readAvailability = (): Availability[] | null => {
    const result: Availability[] = [];
    for (const { day, start, end } of availabilityFields) {
      if (start.validity.badInput || end.validity.badInput) return null;
      if (day.value || start.value || end.value) result.push({ day: day.value, start: start.value, end: end.value });
    }
    return result;
  };
  const clearAvailability = () => {
    availabilityDetails.open = false;
    for (const { day, start, end } of availabilityFields) day.value = start.value = end.value = '';
  };
  const describeAvailability = (entries: readonly Availability[]) => entries.length ?
    ` Shorter hours for this preview only (not saved): ${entries.map(({ day, start, end }) => `${day} · ${start}–${end}`).join('; ')}.` : '';
  let choiceRows: { row: HTMLLIElement; input: HTMLInputElement; task: DraftTask }[] = [];
  let subjectScope: { subject: string; day: string } | null = null;
  const selection = () => choiceRows.filter(({ row, input }) =>
    row.parentElement === choices && !row.hidden && !input.disabled && input.checked).map(({ task }) => task.id);
  const filterChoices = () => {
    search.disabled = panel.hidden || fieldset.disabled;
    clearSearch.disabled = search.disabled || search.value === '';
    if (subjectScope && (localDay(new Date()) !== subjectScope.day ||
        !choiceRows.some(({ task }) => task.subject === subjectScope?.subject))) subjectScope = null;
    subjectControls.hidden = panel.hidden || subjectScope === null;
    clearSubject.disabled = search.disabled || pending !== null || reviewed !== null;
    subjectStatus.textContent = subjectScope && !panel.hidden
      ? `Weekly subject: ${subjectScope.subject || 'Unassigned'}. Other selected deadlines stay selected.` : '';
    const raw = search.value;
    const query = raw.length <= 160 && !/\p{Cc}/u.test(raw) ? foldWeekSearch(raw.trim()) : null;
    const selected = new Set(selection());
    let matches = 0;
    let pinned = 0;
    for (const { row, input, task } of choiceRows) {
      const match = weeklyDeadlineMatches(task, query, subjectScope?.subject ?? null);
      const checked = selected.has(task.id);
      if (match) matches++;
      else if (checked) pinned++;
      row.hidden = !match && !checked;
      input.disabled = row.hidden;
      if (!checked) input.checked = false;
    }
    searchStatus.textContent = search.disabled || (query === '' && !subjectScope) ? '' : query === null
      ? 'Enter up to 160 search characters without control characters.'
      : `${matches} matching ${matches === 1 ? 'deadline' : 'deadlines'}.` +
        (pinned ? ` ${pinned} selected ${pinned === 1 ? 'deadline stays' : 'deadlines stay'} visible.` : '');
  };
  const canFilter = () => !panel.hidden && !fieldset.disabled && !search.disabled && document.visibilityState === 'visible';
  search.addEventListener('input', () => { if (canFilter()) filterChoices(); });
  clearSearch.addEventListener('click', () => {
    if (!canFilter() || clearSearch.disabled) return;
    search.value = '';
    filterChoices();
    search.focus();
  });
  clearSubject.addEventListener('click', event => {
    if (!event.isTrusted || !canFilter() || !subjectScope || pending || reviewed ||
        clearSubject.disabled || clearSubject.closest('[hidden], [inert]')) return;
    subjectScope = null;
    filterChoices();
    search.focus();
  });
  const hasSubject = (subject: string, day: string) => day === dateWindowStart &&
    choiceRows.some(({ task }) => task.subject === subject);
  const effortInputs = () => [...effortList.querySelectorAll<HTMLInputElement>('input[data-effort-deadline]')];
  const readEffort = () => effortInputs().filter(input => input.value !== '' || input.validity.badInput)
    .map(input => ({ deadlineId: input.dataset.effortDeadline ?? '', minutes: input.valueAsNumber }));
  const drawEffort = () => {
    const ids = selection();
    const inputs = effortInputs();
    if (ids.length > MAX_WEEK_DEADLINES) {
      effortGroup.hidden = true;
      for (const input of inputs) input.disabled = true;
      return;
    }
    const previous = new Map(inputs.map(input => [input.dataset.effortDeadline, input.value]));
    effortList.replaceChildren(...ids.flatMap(id => {
      const task = tasks?.find(candidate => candidate.id === id);
      if (!task) return [];
      const row = document.createElement('li');
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '5';
      input.max = '120';
      input.step = '1';
      input.value = previous.get(id) ?? '';
      input.dataset.effortDeadline = id;
      input.setAttribute('aria-describedby', 'manual-week-effort-help');
      label.append(`Minutes for ${task.title} · Due ${task.dueDate}${task.subject ? ` · ${task.subject}` : ''} `, input);
      row.append(label);
      return [row];
    }));
    effortGroup.hidden = effortList.childElementCount === 0;
  };
  const deadlineContext = ({ title, dueDate, subject }: DraftTask) =>
    `${title} · Due ${dueDate}${subject ? ` · ${subject}` : ''}`;
  const requestedMinutes = (snapshot: WeekSnapshot, task: DraftTask) => snapshot.effort.length
    ? ` · Requested ${snapshot.effort.find(item => item.deadlineId === task.id)?.minutes ?? snapshot.duration} min` : '';
  const hideExplanation = () => {
    explanation.hidden = true;
    explanationRows.replaceChildren();
  };
  const updateReview = () => {
    clearSelected.disabled = !canFilter() || pending !== null || selection().length === 0;
    clearSubject.disabled = !canFilter() || pending !== null || reviewed !== null;
    explain.hidden = !shown?.plan.some(row => row.slot === null);
    explain.disabled = explain.hidden || reviewed !== null || pending !== null;
    openReview.hidden = !shown?.plan.some(row => row.slot !== null);
    const kept = keptIds().length;
    openReview.disabled = openReview.hidden || kept === 0 || reviewed !== null || pending !== null;
    for (const { input } of keepRows) input.disabled = pending !== null;
    keptStatus.hidden = keepRows.length === 0;
    keptStatus.textContent = !keepRows.length ? '' : kept ?
      `${kept} of ${keepRows.length} fitted sessions selected to review.` :
      'Select at least one fitted session to review. Nothing was added.';
    reviewPanel.hidden = reviewed === null;
    cancel.disabled = pending !== null;
    confirm.disabled = pending !== null;
    updateShortcut();
  };
  const closeReview = () => {
    reviewed = null;
    reviewScope.textContent = '';
    reviewRows.replaceChildren();
    updateReview();
  };
  const clearResult = (message = '') => {
    clearSaved();
    shown = null;
    keepRows = [];
    hideExplanation();
    closeReview();
    results.replaceChildren();
    status.textContent = message;
  };
  clearSelected.addEventListener('click', event => {
    if (!event.isTrusted || clearSelected.disabled || !canFilter() || pending ||
        !panel.contains(clearSelected) || clearSelected.closest('[hidden], [inert]')) return;
    for (const { input } of choiceRows) input.checked = false;
    filterChoices();
    drawEffort();
    clearResult('Deadline selection and its optional minutes cleared. Other preview settings are unchanged. Nothing was saved.');
    search.focus();
  });
  const updateExclusions = (next: readonly ReviewedCalendarExclusion[], message = '') => {
    const active = document.activeElement;
    const restoreFocus = exclusionButtons.contains(active) || active === openReview || reviewPanel.contains(active);
    exclusions = next;
    exclusionNotice.hidden = next.length === 0;
    exclusionText.textContent = describeExclusions(next).trim();
    exclusionButtons.replaceChildren(...next.map((value, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = next.length === 1 ? 'Clear weekly calendar exclusion' : `Clear exclusion ${index + 1}`;
      if (next.length > 1) button.setAttribute('aria-label', `${button.textContent}: ${describeExclusion(value).trim()}`);
      button.addEventListener('click', event => {
        if (!event.isTrusted || exclusions !== next || !exclusionButtons.contains(button) ||
            button.closest('[hidden], [inert]') || pending || document.visibilityState !== 'visible') return;
        updateExclusions(next.filter(item => item !== value), 'Temporary calendar exclusion cleared. Preview the week again.');
      });
      return button;
    }));
    clearResult(panel.hidden ? '' : message);
    if (restoreFocus && !panel.hidden && document.visibilityState === 'visible') status.focus();
  };
  const clearCalendarConflict = (message = 'Temporary calendar exclusion cleared. Preview the week again.') => {
    if (exclusions.length) updateExclusions([], message);
  };
  const current = (snapshot: WeekSnapshot, now = new Date()) => {
    const ids = selection();
    const effort = readEffort();
    const availability = readAvailability();
    return availability !== null && availability.length === snapshot.availability.length &&
      availability.every(({ day, start, end }, index) => {
        const old = snapshot.availability[index];
        return old?.day === day && old.start === start && old.end === end;
      }) && !panel.hidden && document.visibilityState === 'visible' && shown === snapshot &&
      snapshot.exclusions === exclusions && exclusions.every(value => value.isCurrent(now)) &&
      duration.valueAsNumber === snapshot.duration && skipDate.value === snapshot.skipDay && ids.length === snapshot.plan.length &&
      snapshot.plan.every(row => ids.includes(row.task.id)) && effort.length === snapshot.effort.length &&
      effort.every((entry, index) => entry.deadlineId === snapshot.effort[index]?.deadlineId &&
        entry.minutes === snapshot.effort[index]?.minutes) &&
      manualWeekIsCurrent(snapshot.plan, snapshot.hours, snapshot.blocks, snapshot.duration, now, snapshot.skipDay,
        effort, availability, intervalsFor(snapshot.exclusions));
  };
  const isReviewed = (review: WeeklySelection) => {
    const kept = keptIds();
    return reviewed === review && kept.length > 0 && kept.length === review.kept.length &&
      kept.every((id, index) => id === review.kept[index]) && current(review.snapshot);
  };
  let shortcutTimer: number | undefined;
  const hideShortcut = () => {
    window.clearTimeout(shortcutTimer);
    shortcutTimer = undefined;
    shortcut.hidden = resume.disabled = true;
    shortcutCount.textContent = '';
  };
  const updateShortcut = () => {
    if (!reviewed || pending || !isReviewed(reviewed)) { hideShortcut(); return; }
    const starts = reviewed.snapshot.plan.flatMap(({ slot }) => slot ? [Date.parse(`${slot.day}T${slot.start}:00`)] : []);
    const expiresIn = Math.min(...starts) - Date.now();
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) { hideShortcut(); return; }
    window.clearTimeout(shortcutTimer);
    const count = reviewed.kept.length;
    shortcutCount.textContent = `${count} ${count === 1 ? 'session' : 'sessions'} ready for your review. Nothing was saved.`;
    shortcut.hidden = resume.disabled = false;
    // A plan can change as time passes, even without an input or store change.
    shortcutTimer = window.setTimeout(hideShortcut, expiresIn);
  };
  window.addEventListener('hashchange', updateShortcut);
  const advanceDateChoices = (now: Date) => {
    const today = localDay(now);
    if (today === dateWindowStart) return '';
    dateWindowStart = today;
    const chosen = skipDate.value;
    const dates = Array.from({ length: 7 }, (_, offset) => localDay(now, offset));
    skipDate.replaceChildren(new Option('None', ''), ...dates.map(day => new Option(day, day)));
    skipDate.value = dates.includes(chosen) ? chosen : '';
    let expired = 0;
    for (const { day, start, end } of availabilityFields) {
      const date = day.value;
      day.replaceChildren(new Option('None', ''), ...dates.map(value => new Option(value, value)));
      if (date && !dates.includes(date)) {
        // Hours anchored to a departed date must not turn into an invalid
        // partial override. Still keep edits in rows without a chosen date.
        day.value = start.value = end.value = '';
        expired++;
      } else day.value = date;
    }
    return expired === 0 ? '' : expired === 1
      ? 'Removed one shorter-hours choice outside the updated seven-day window.'
      : `Removed ${expired} shorter-hours choices outside the updated seven-day window.`;
  };
  const withDateNotice = (message: string, notice: string) => notice ? `${message} ${notice}` : message;
  const refresh = () => {
    const previous = new Set(selection());
    const now = new Date();
    const dateNotice = advanceDateChoices(now);
    const available = panel.hidden || failed ? [] : weeklyCandidates(tasks ?? [], now);
    choiceRows = available.map(task => {
      const row = document.createElement('li');
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = task.id;
      input.checked = previous.has(task.id);
      input.addEventListener('click', event => {
        if (row.parentElement !== choices || row.hidden || input.disabled || fieldset.disabled ||
            panel.hidden || document.visibilityState !== 'visible') event.preventDefault();
      });
      label.append(input, ` ${deadlineContext(task)}`);
      row.append(label);
      return { row, input, task };
    });
    choices.replaceChildren(...choiceRows.map(({ row }) => row));
    drawEffort();
    const overLimit = (tasks?.length ?? 0) > MAX_DRAFTS || (blocks?.length ?? 0) > MAX_STUDY_BLOCKS;
    fieldset.disabled = panel.hidden || failed || overLimit || tasks === undefined || blocks === undefined ||
      !hours || !available.length;
    filterChoices();
    if (panel.hidden) clearResult();
    else if (failed) clearResult('Your saved manual deadlines, preferred hours or study blocks could not be read.');
    else if (overLimit) clearResult('The last-loaded manual planner is larger than this preview supports.');
    else if (tasks === undefined || blocks === undefined || hours === undefined) clearResult('Reading your saved manual plan…');
    else if (hours === null) clearResult('Save preferred study hours before previewing a manual week.');
    else if (!available.length) clearResult('No open, unsnoozed manual deadlines are due later in these seven local dates.');
    else clearResult(dateNotice);
  };
  form.addEventListener('input', event => {
    if (panel.hidden || fieldset.disabled || document.visibilityState !== 'visible') return;
    if (event.target instanceof HTMLInputElement && choices.contains(event.target)) {
      const choice = choiceRows.find(({ input }) => input === event.target);
      if (!choice || choice.row.hidden || choice.input.disabled) {
        event.target.checked = false;
        return;
      }
      const focused = document.activeElement === choice.input;
      filterChoices();
      if (focused && choice.row.hidden) search.focus();
      drawEffort();
    }
    clearResult(selection().length > MAX_WEEK_DEADLINES ? 'Choose at most five manual deadlines.' : '');
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || fieldset.disabled || pending || !tasks || !hours || !blocks ||
        document.visibilityState !== 'visible') return;
    clearSaved();
    const now = new Date();
    const liveExclusions = exclusions.filter(value => value.isCurrent(now));
    if (liveExclusions.length !== exclusions.length) {
      updateExclusions(liveExclusions, 'A calendar exclusion is no longer current. Preview again or choose a current calendar time.');
      status.focus();
      return;
    }
    const dateNotice = advanceDateChoices(now);
    const ids = selection();
    if (ids.length === 0 || ids.length > MAX_WEEK_DEADLINES) {
      clearResult(withDateNotice('Choose one to five manual deadlines.', dateNotice));
      status.focus();
      return;
    }
    const skipDay = skipDate.value;
    const effort = readEffort();
    const availability = readAvailability();
    const dates = Array.from({ length: 7 }, (_, offset) => localDay(now, offset));
    if (availability === null || !availableHours(availability, hours, dates, skipDay)) {
      clearResult(withDateNotice('Choose distinct dates in the next seven local dates and shorter hours within your saved hours. ' +
        'Do not use a skipped date. Leave unused rows blank.', dateNotice));
      status.focus();
      return;
    }
    const plan = previewManualStudyWeek(tasks, ids, hours, blocks, duration.valueAsNumber, now, skipDay,
      effort, availability, intervalsFor(exclusions));
    if (!plan) {
      refresh();
      if (!fieldset.disabled) {
        clearResult(withDateNotice('The selected deadlines, session length or skipped date are no longer valid. Review and preview again.',
          dateNotice));
      } else if (dateNotice) status.textContent = withDateNotice(status.textContent ?? '', dateNotice);
      status.focus();
      return;
    }
    const placed = plan.filter(item => item.slot !== null).length;
    shown = {
      plan: plan.map(({ task, slot }) => ({ task: { ...task }, slot: slot ? { ...slot } : null })),
      hours: { ...hours },
      blocks: blocks.map(block => ({ ...block })),
      duration: duration.valueAsNumber,
      skipDay,
      effort,
      availability,
      exclusions,
    };
    const snapshot = shown;
    keepRows = [];
    const rows = plan.map(({ task, slot }) => {
      const li = document.createElement('li');
      const description = slot ? `${slot.day} · ${slot.start}–${slot.end} local time` : 'No session fit before the due date.';
      const text = `${deadlineContext(task)} · ${description}${requestedMinutes(snapshot, task)}`;
      if (slot) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = true;
        input.setAttribute('aria-label', 'Keep suggested session: ' + text);
        const canSelect = () => shown === snapshot && !panel.hidden && !pending && !input.disabled &&
          document.visibilityState === 'visible' && li.parentElement === results && li.contains(input);
        input.addEventListener('click', event => { if (!canSelect()) event.preventDefault(); });
        input.addEventListener('change', () => {
          if (!canSelect()) return;
          if (reviewed) closeReview();
          else updateReview();
        });
        label.append(input, text);
        li.append(label);
        keepRows.push({ row: li, input, deadlineId: task.id });
      } else li.textContent = text;
      return li;
    });
    hideExplanation();
    results.replaceChildren(...rows);
    closeReview();
    const checked = wallTime(now.getHours() * 60 + now.getMinutes());
    status.textContent = withDateNotice(`Suggested ${placed} of ${plan.length} sessions. ${plan.length - placed} did not fit. ` +
      (skipDay ? `Skipped ${skipDay}. ` : '') + `Checked ${localDay(now)} at ${checked} local time. Nothing was added.` +
      describeAvailability(availability) + describeExclusions(snapshot.exclusions), dateNotice);
    status.focus();
  });
  const stale = 'The reviewed plan is no longer current. Nothing was added. Preview it again.';
  explain.addEventListener('click', () => {
    const snapshot = shown;
    if (!snapshot || explain.hidden || explain.disabled) return;
    const now = new Date();
    if (!current(snapshot, now)) { clearResult(stale); status.focus(); return; }
    const reasons = explainManualWeekShortfalls(snapshot.plan, snapshot.hours, snapshot.blocks,
      snapshot.duration, now, snapshot.skipDay, snapshot.effort, snapshot.availability, intervalsFor(snapshot.exclusions));
    const descriptions: Record<WeeklyShortfall, string> = {
      'skipped-date': 'A session would fit if you did not skip the selected date.',
      'earlier-suggestions': 'A session would fit without the earlier suggestions in this preview.',
      'saved-blocks': 'A session would fit without your saved manual study blocks.',
      'shorter-hours': 'A session would fit without the shorter hours for this preview.',
      'calendar-exclusion': 'A session would fit without the temporary calendar exclusion.',
      'no-valid-time': 'No uninterrupted time of the requested length fits before the deadline under these local rules.',
    };
    const items = reasons.flatMap(({ deadlineId, reason }) => {
      const row = snapshot.plan.find(({ task }) => task.id === deadlineId);
      if (!row) return [];
      const minutes = snapshot.effort.find(item => item.deadlineId === deadlineId)?.minutes ?? snapshot.duration;
      const item = document.createElement('li');
      item.textContent = `${deadlineContext(row.task)} · ${minutes} min · ${descriptions[reason]}`;
      return [item];
    });
    explanationRows.replaceChildren(...items);
    explanation.hidden = items.length === 0;
    if (items.length) explanationHeading.focus();
  });
  openReview.addEventListener('click', () => {
    const snapshot = shown;
    if (!snapshot || openReview.disabled || openReview.hidden) return;
    if (!current(snapshot)) { clearResult(stale); status.focus(); return; }
    const included = keptIds();
    const items = snapshot.plan.flatMap(({ task, slot }) => {
      if (!slot || !included.includes(task.id)) return [];
      const item = document.createElement('li');
      item.textContent = `${deadlineContext(task)} · ${slot.day} · ${slot.start}–${slot.end} local time${requestedMinutes(snapshot, task)}`;
      return [item];
    });
    if (!items.length) return;
    reviewed = { snapshot, kept: included };
    const unchecked = keepRows.length - items.length;
    reviewScope.textContent = `Add ${items.length} manual study block(s) to this browser only. ` +
      `${snapshot.plan.length - keepRows.length} requested session(s) that did not fit will not be added.` +
      (unchecked ? ` ${unchecked} fitted suggestion(s) left unchecked will not be added.` : '') +
      (snapshot.skipDay ? ` Skipped ${snapshot.skipDay} for this preview.` : '') +
      describeAvailability(snapshot.availability) + describeExclusions(snapshot.exclusions);
    reviewRows.replaceChildren(...items);
    updateReview();
    cancel.focus();
  });
  resume.addEventListener('click', event => {
    if (!event.isTrusted || !reviewed || pending || shortcut.hidden || resume.disabled ||
        reviewPanel.hidden || panel.hidden || document.visibilityState !== 'visible' ||
        resume.closest('[hidden], [inert]')) return;
    if (!isReviewed(reviewed)) {
      clearResult(stale);
      status.focus();
      return;
    }
    cancel.focus();
  });
  cancel.addEventListener('click', () => {
    if (panel.hidden || !reviewed || pending || reviewPanel.hidden) return;
    closeReview();
    openReview.focus();
  });
  confirm.addEventListener('click', async () => {
    const review = reviewed;
    if (panel.hidden || !review || pending || reviewPanel.hidden) return;
    if (!isReviewed(review)) { clearResult(stale); status.focus(); return; }
    const { snapshot, kept } = review;
    const token = {};
    pending = token;
    updateReview();
    try {
      const sessions = snapshot.plan.flatMap(({ task, slot }) => slot && kept.includes(task.id) ? [{
        deadlineId: task.id, block: { id: crypto.randomUUID(), title: task.title, day: slot.day, start: slot.start, end: slot.end },
      }] : []);
      const result = await save({ selected: snapshot.plan.map(row => row.task), hours: snapshot.hours,
        existingBlocks: snapshot.blocks, sessions }, () => pending === token && !reviewPanel.hidden && isReviewed(review));
      if (pending !== token || panel.hidden || document.visibilityState !== 'visible') return;
      if (result === 'added') {
        clearResult(`Added ${sessions.length} manual study block(s) in this browser. No calendar was changed.`);
        savedList.replaceChildren(...sessions.map(({ block }) => {
          const row = document.createElement('li');
          const description = `${block.title} · ${block.day} · ${block.start}–${block.end}`;
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = 'Find in Study Blocks';
          button.setAttribute('aria-label', `Find saved session in Study Blocks: ${description}`);
          button.setAttribute('aria-describedby', savedStatus.id);
          button.addEventListener('click', event => {
            if (!event.isTrusted || panel.hidden || pending || savedList.hidden ||
                document.visibilityState !== 'visible' || !savedList.contains(button) ||
                button.closest('[hidden], [inert]')) return;
            savedStatus.textContent = findSavedBlock(block);
          });
          row.append(description, ' ', button);
          return row;
        }));
        savedList.hidden = false;
        savedSessions = sessions.map(({ block }) => block);
        calendarActions.hidden = false;
      } else if (result === 'blocked') {
        closeReview();
        status.textContent = 'Finish or cancel other planner edits, then review again. Nothing was added.';
      } else if (result === 'capacity') {
        clearResult('There is not enough room for all the reviewed sessions. Nothing was added.');
      } else if (result === 'failed') {
        clearResult('Could not save the reviewed sessions in this browser. Nothing was added.');
      } else {
        clearResult(stale);
      }
      status.focus();
    } catch {
      if (pending === token && !panel.hidden && document.visibilityState === 'visible') {
        clearResult('Could not add these sessions. Preview again before trying another review.');
        status.focus();
      }
    } finally {
      if (pending === token) { pending = null; updateReview(); }
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (panel.hidden) return;
    if (document.visibilityState === 'visible') refresh();
    else { pending = null; clearCalendarConflict(''); clearResult(); }
  });
  window.addEventListener('pagehide', () => {
    search.value = '';
    subjectScope = null;
    for (const { input } of choiceRows) input.checked = false;
    filterChoices();
    effortList.replaceChildren();
    effortGroup.hidden = true;
    skipDate.value = '';
    clearAvailability();
    pending = null;
    clearCalendarConflict('');
    form.reset();
    clearResult();
  });

  return {
    refresh,
    clearCalendarConflict,
    hasSubject,
    openSubject(subject: string, day: string) {
      const now = new Date();
      if (day !== localDay(now) || !hasSubject(subject, day) ||
          !weeklyCandidates(tasks ?? [], now).some(task => task.subject === subject)) {
        return 'This subject has no current deadlines in the weekly preview window.';
      }
      if (!canFilter() || pending || reviewed) return 'Finish the open weekly review or save preferred hours before finding a subject.';
      subjectScope = { subject, day };
      filterChoices();
      search.focus();
      return '';
    },
    avoidCalendarEvent(value: ReviewedCalendarExclusion) {
      if (panel.hidden || fieldset.disabled || pending || document.visibilityState !== 'visible' ||
          !value.isCurrent(new Date()) || (exclusions.length && exclusions[0]?.source !== value.source)) return false;
      if (exclusions.some(item => item.identity === value.identity)) return true;
      if (exclusions.length >= MAX_WEEK_CALENDAR_EXCLUSIONS) return false;
      updateExclusions([...exclusions, value]);
      duration.focus();
      return true;
    },
    reset() {
      tasks = undefined;
      blocks = undefined;
      hours = undefined;
      failed = false;
      pending = null;
      clearCalendarConflict('');
      search.value = '';
      subjectScope = null;
      choiceRows = [];
      choices.replaceChildren();
      effortList.replaceChildren();
      effortGroup.hidden = true;
      skipDate.value = '';
      clearAvailability();
      form.reset();
      refresh();
    },
    setTasks(value: DraftTask[]) { tasks = value; refresh(); },
    setHours(value: StudyHours | null) { hours = value; refresh(); },
    setBlocks(value: StudyBlock[]) { blocks = value; refresh(); },
    unavailable() { failed = true; refresh(); },
  };
}

export function wireDeadlinePrepPlan(panel: HTMLElement, prepare: (slot: ProposedSlot, title?: string) => ReturnType<PrepareSlot>) {
  const form = panel.querySelector<HTMLFormElement>('#deadline-prep-form');
  const fieldset = form?.querySelector('fieldset');
  const deadline = form?.querySelector<HTMLSelectElement>('[name=deadline]');
  const duration = form?.querySelector<HTMLInputElement>('[name=minutes]');
  const requested = form?.querySelector<HTMLSelectElement>('[name=sessions]');
  const copyTitle = form?.querySelector<HTMLInputElement>('[name=copy-title]');
  const status = panel.querySelector<HTMLElement>('#deadline-prep-status');
  const results = panel.querySelector<HTMLElement>('#deadline-prep-results');
  if (!form || !fieldset || !deadline || !duration || !requested || !copyTitle || !status || !results) return null;

  let tasks: DraftTask[] | undefined;
  let hours: StudyHours | null | undefined;
  let blocks: StudyBlock[] | undefined;
  let failed = false;
  const candidates = (now: Date) => tasksForView(tasks ?? [], localDay(now)).later;
  const clearResult = (message = '') => {
    results.replaceChildren();
    status.textContent = message;
  };
  const refresh = () => {
    const previous = deadline.value;
    const available = panel.hidden || failed ? [] : candidates(new Date());
    deadline.replaceChildren(new Option('Choose a future manual deadline', ''),
      ...available.map(task => new Option(
        `${task.title} · Due ${task.dueDate}${task.subject ? ` · ${task.subject}` : ''}`, task.id,
      )));
    deadline.value = available.some(task => task.id === previous) ? previous : '';
    fieldset.disabled = panel.hidden || failed || tasks === undefined || blocks === undefined || !hours || !available.length;
    if (panel.hidden) clearResult();
    else if (failed) clearResult('Your saved manual deadlines, preferred hours or study blocks could not be read.');
    else if (tasks === undefined || blocks === undefined || hours === undefined) clearResult('Reading your saved manual plan…');
    else if (hours === null) clearResult('Save preferred study hours before previewing prep sessions.');
    else if (!available.length) clearResult('Add a future, open manual deadline that is not snoozed.');
    else clearResult();
  };

  form.addEventListener('input', () => { if (!fieldset.disabled && !panel.hidden) clearResult(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (panel.hidden || fieldset.disabled || !hours || blocks === undefined) return;
    const now = new Date();
    const selected = candidates(now).find(task => task.id === deadline.value);
    if (!selected) {
      refresh();
      if (!fieldset.disabled) clearResult('Choose a future, open manual deadline that is not snoozed.');
      return;
    }
    const count = Number(requested.value);
    const minutes = duration.valueAsNumber;
    const includeTitle = copyTitle.checked;
    const result = previewPrepSessions(hours, blocks, selected.dueDate, minutes, count, now);
    if (!result) { clearResult('Choose 1–3 sessions of 5–120 whole minutes each.'); return; }
    const rows = result.slots.map(slot => {
      const li = document.createElement('li');
      const time = document.createElement('span');
      time.textContent = `${slot.day} · ${slot.start}–${slot.end} local time`;
      const use = document.createElement('button');
      use.type = 'button';
      use.textContent = includeTitle ? 'Use title and times' : 'Use these times';
      use.setAttribute('aria-label', `${use.textContent}: ${time.textContent}`);
      use.addEventListener('click', event => {
        if (panel.hidden || fieldset.disabled || document.visibilityState !== 'visible' ||
            !results.contains(use) || use.closest('[hidden], [inert]') || !hours || blocks === undefined ||
            (includeTitle && !event.isTrusted)) return;
        const checked = new Date();
        const current = deadline.value === selected.id && duration.valueAsNumber === minutes &&
          Number(requested.value) === count && copyTitle.checked === includeTitle && candidates(checked).includes(selected)
          ? previewPrepSessions(hours, blocks, selected.dueDate, minutes, count, checked) : null;
        if (!current?.slots.some(candidate => candidate.day === slot.day &&
          candidate.start === slot.start && candidate.end === slot.end)) {
          status.textContent = 'This prep session is no longer current. Preview again. Nothing was added.';
          return;
        }
        const outcome = prepare(slot, includeTitle ? selected.title : undefined);
        if (outcome === 'prepared') {
          status.textContent = includeTitle ? 'Title and times copied to the manual study block form. Nothing was added.' :
            'Times copied to the manual study block form. Nothing was added.';
        } else if (outcome === 'dirty') {
          status.textContent = 'The study block form has unsaved changes. Nothing was changed.';
        } else {
          status.textContent = 'The study block form is unavailable. Nothing was changed.';
        }
      });
      li.append(time, ' ', use);
      return li;
    });
    results.replaceChildren(...rows);
    status.textContent = `Found ${rows.length} of ${count} requested sessions before ${selected.dueDate}.` +
      (result.shortfall ? ` ${result.shortfall} did not fit in the date window.` : '') + ' Nothing was added.';
  });

  return {
    refresh,
    openDeadline(task: DraftTask) {
      if (panel.hidden || document.visibilityState !== 'visible' || fieldset.disabled) {
        return 'The prep form is not ready. Save preferred hours first if none are saved.';
      }
      if (!candidates(new Date()).includes(task) || ![...deadline.options].some(option => option.value === task.id)) {
        return 'This deadline is no longer available for prep. Nothing was changed.';
      }
      if (deadline.value && deadline.value !== task.id) {
        return 'A different deadline is already selected in prep. Clear it there before opening this one.';
      }
      if (deadline.value !== task.id) {
        deadline.value = task.id;
        clearResult('Deadline selected from Today. Choose Preview prep sessions when ready.');
      }
      deadline.focus();
      return '';
    },
    reset() {
      tasks = undefined;
      blocks = undefined;
      hours = undefined;
      failed = false;
      form.reset();
      refresh();
    },
    setTasks(value: DraftTask[]) { tasks = value; refresh(); },
    setHours(value: StudyHours | null) { hours = value; refresh(); },
    setBlocks(value: StudyBlock[]) { blocks = value; refresh(); },
    unavailable() { failed = true; refresh(); },
  };
}

export function wireStudySlot(panel: HTMLElement, prepare: PrepareSlot) {
  const form = panel.querySelector<HTMLFormElement>('#study-slot-form');
  const fieldset = form?.querySelector('fieldset');
  const find = form?.querySelector<HTMLButtonElement>('button[type=submit]');
  const duration = form?.querySelector<HTMLInputElement>('[name=duration]');
  const from = form?.querySelector<HTMLInputElement>('[name=from]');
  const by = form?.querySelector<HTMLInputElement>('[name=by]');
  const status = panel.querySelector<HTMLElement>('#study-slot-status');
  const details = panel.querySelector<HTMLAnchorElement>('#study-slot-details');
  const use = panel.querySelector<HTMLButtonElement>('#study-slot-use');
  const clearSuggestion = panel.querySelector<HTMLButtonElement>('#study-slot-clear-result');
  const choices = panel.querySelector<HTMLFieldSetElement>('#study-slot-choices');
  const options = choices?.querySelector<HTMLElement>('#study-slot-options');
  const avoidance = panel.querySelector<HTMLElement>('#study-slot-avoidance');
  const avoidedTime = avoidance?.querySelector<HTMLElement>('#study-slot-avoided-time');
  const clearAvoidance = avoidance?.querySelector<HTMLButtonElement>('button');
  if (!form || !fieldset || !find || !duration || !from || !by || !status || !details || !use || !clearSuggestion ||
      !choices || !options || !avoidance || !avoidedTime || !clearAvoidance) return null;
  let conflict: TemporaryCalendarConflict | undefined;
  let hours: StudyHours | null | undefined;
  let blocks: StudyBlock[] | undefined;
  let unavailable = false;
  let shown: { slots: ProposedSlot[]; from: string; by: string; duration: number; selected: number; at: Date } | null = null;
  const describe = (slot: ProposedSlot) => `${slot.day} · ${slot.start}–${slot.end} local time`;
  const canAct = (control: HTMLElement) => panel.isConnected && !panel.hidden && !fieldset.disabled &&
    panel.contains(control) && !control.closest('[hidden], [inert]') && document.visibilityState === 'visible';
  const message = (text: string, showDetails = false) => {
    shown = null;
    status.textContent = text;
    details.hidden = !showDetails;
    use.hidden = true;
    clearSuggestion.hidden = true;
    choices.hidden = true;
    options.replaceChildren();
  };
  const stale = () => {
    const restoreFocus = document.activeElement === use || choices.contains(document.activeElement);
    message('This suggestion is no longer current. Find a slot again. Nothing was added.', true);
    if (restoreFocus) details.focus();
  };
  const getCurrent = (review: NonNullable<typeof shown>, index: number) => {
    if (!hours || blocks === undefined || from.validity.badInput || by.validity.badInput ||
        review.from !== from.value || review.by !== by.value || review.duration !== duration.valueAsNumber) return null;
    const earlier = review.slots[index];
    const current = compareStudySlots(hours, blocks, review.duration, review.by, new Date(), review.from, conflict);
    const slot = current.kind === 'choices' ? current.slots[index] : null;
    return slot && slot.day === earlier?.day && slot.start === earlier.start && slot.end === earlier.end ? slot : null;
  };
  const describeSelection = (review: NonNullable<typeof shown>) => {
    const { at } = review;
    const slot = review.slots[review.selected];
    if (!slot) return;
    const checked = wallTime(at.getHours() * 60 + at.getMinutes());
    status.textContent = `${describe(slot)}. Checked ${localDay(at)} at ${checked}. Nothing was added.`;
  };
  const clearResult = () => {
    fieldset.disabled = unavailable || !hours || blocks === undefined;
    if (unavailable) message('Your saved study hours or blocks could not be read.');
    else if (hours === undefined || blocks === undefined) message('Reading your saved hours and study blocks…');
    else if (hours === null) message('Save preferred study hours above to search for a slot.');
    else message('');
  };

  form.addEventListener('input', () => {
    if (!panel.hidden && !fieldset.disabled) clearResult();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!canAct(form) || !hours || blocks === undefined) return;
    const now = new Date();
    const result: SlotChoices = from.validity.badInput || (from.value !== '' && by.validity.badInput)
      ? { kind: 'invalid-range' } : compareStudySlots(hours, blocks, duration.valueAsNumber, by.value, now, from.value, conflict);
    if (result.kind === 'choices') {
      const review = { slots: result.slots, from: from.value, by: by.value, duration: duration.valueAsNumber, selected: 0, at: now };
      shown = review;
      describeSelection(review);
      details.hidden = false;
      use.hidden = false;
      clearSuggestion.hidden = false;
      choices.hidden = result.slots.length < 2;
      options.replaceChildren(...(choices.hidden ? [] : result.slots.map((slot, index) => {
        const row = document.createElement('div');
        const label = document.createElement('label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'study-slot-option';
        radio.checked = index === 0;
        radio.addEventListener('change', () => {
          if (shown !== review || !canAct(radio) || !options.contains(radio) || !radio.checked) return;
          if (!getCurrent(review, index)) { stale(); return; }
          review.selected = index;
          describeSelection(review);
        });
        label.append(radio, ' ', describe(slot));
        row.append(label);
        return row;
      })));
    } else if (result.kind === 'no-fit') {
      message(conflict
        ? 'No slot fits your saved hours, blocks, dates and temporarily avoided time in the next seven days.'
        : 'No slot fits your saved hours, study blocks and selected dates in the next seven days.');
    } else if (result.kind === 'invalid-date') {
      message('Choose a valid local date.');
    } else if (result.kind === 'invalid-range') {
      message('Choose a From date within the next seven local dates and not after the By date.');
    } else {
      message('Choose a duration between 5 and 120 whole minutes.');
    }
  });

  clearSuggestion.addEventListener('click', event => {
    if (!event.isTrusted || !shown || !canAct(clearSuggestion) || !canAct(find) || find.disabled) return;
    message('Result cleared. Search preferences were kept.');
    find.focus();
  });

  use.addEventListener('click', () => {
    if (!shown || !canAct(use)) return;
    const current = getCurrent(shown, shown.selected);
    if (!current) { stale(); return; }
    const outcome = prepare(current);
    if (outcome === 'prepared') {
      message('Times copied to the manual form. Nothing was added.', true);
    } else if (outcome === 'dirty') {
      message('Your manual form already has unsaved changes. Nothing was changed. Finish or clear it, then find a slot again.', true);
    } else {
      status.textContent = 'The manual study block form is unavailable. Nothing was changed.';
    }
  });

  const dropConflict = () => {
    if (!conflict) return;
    conflict = undefined;
    avoidance.hidden = true;
    avoidedTime.textContent = '';
    if (document.activeElement === clearAvoidance && canAct(duration)) duration.focus();
    clearResult();
  };
  clearAvoidance.addEventListener('click', () => {
    if (canAct(clearAvoidance)) dropConflict();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') return;
    dropConflict();
    if (shown) message('');
  });
  window.addEventListener('pagehide', () => {
    dropConflict();
    if (shown) message('');
  });

  return {
    prepareDay(date: string) {
      const now = new Date();
      if (!canAct(duration) || !hours || blocks === undefined || !isLocalDay(date) ||
          date < localDay(now) || date > localDay(now, 6)) {
        return 'The study slot search is unavailable for this date. Nothing was changed.';
      }
      if (shown) return 'Clear the current study slot result first. Nothing was changed.';
      if (from.value !== '' || by.value !== '' || from.validity.badInput || by.validity.badInput) {
        return 'Clear the current study slot dates first. Nothing was changed.';
      }
      from.value = date;
      by.value = date;
      message('Dates filled. Use Find slot to search this date. Nothing was added.');
      duration.focus();
      return 'Date copied to Study slot search. Nothing was searched or saved.';
    },
    clearCalendarConflict: dropConflict,
    avoidCalendarEvent(interval: TemporaryCalendarConflict) {
      if (!canAct(duration)) return false;
      conflict = interval;
      avoidance.hidden = false;
      avoidedTime.textContent = interval.endDay
        ? `Temporarily avoiding ${interval.day} ${interval.start} through ${interval.endDay} ${interval.end} local time.`
        : `Temporarily avoiding ${interval.day} · ${interval.start}–${interval.end} local time.`;
      clearResult();
      duration.focus();
      return true;
    },
    reset(visible: boolean) {
      dropConflict();
      hours = undefined;
      blocks = undefined;
      unavailable = false;
      form.reset();
      fieldset.disabled = true;
      message(visible ? 'Reading your saved hours and study blocks…' : '');
    },
    setHours(value: StudyHours | null) { hours = value; clearResult(); },
    setBlocks(value: StudyBlock[]) { blocks = value; clearResult(); },
    unavailable() { unavailable = true; clearResult(); },
  };
}
