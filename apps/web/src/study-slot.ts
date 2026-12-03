import { isLocalDay, localDay, orderedStudyBlocks } from './planner-store.ts';
import type { StudyBlock, StudyHours } from './planner-store.ts';

type ProposedSlot = { kind: 'slot'; day: string; start: string; end: string };
type PrepareSlot = (slot: ProposedSlot) => 'prepared' | 'dirty' | 'unavailable';
type SlotResult = ProposedSlot | { kind: 'no-fit' | 'invalid-date' | 'invalid-duration' };

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const wallTime = (minutes: number) =>
  String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');

// A local Date normalizes a skipped time and chooses the first instance of a
// repeated time. Verify the round trip and decline ambiguous endpoints.
function checkedInstant(day: string, minute: number, nextDayOffset: number): number | null {
  const date = new Date(`${day}T${wallTime(minute)}:00`);
  const matches = (candidate: Date) => localDay(candidate) === day &&
    candidate.getHours() * 60 + candidate.getMinutes() === minute && candidate.getSeconds() === 0;
  if (!matches(date)) return null;
  const instant = date.getTime();
  const repeatMinutes = nextDayOffset - date.getTimezoneOffset();
  if (repeatMinutes > 0 && matches(new Date(instant + repeatMinutes * 60_000))) return null;
  return instant;
}

function firstValidGap(
  day: string, start: number, end: number, duration: number, nextDayOffset: number,
): ProposedSlot | null {
  // Preferred hours bound this to at most one day's minutes. Advance only
  // inside the same free gap, never across a stored block.
  for (let minute = start; minute + duration <= end; minute++) {
    const last = minute + duration;
    const actualStart = checkedInstant(day, minute, nextDayOffset);
    if (actualStart === null) continue;
    const actualEnd = checkedInstant(day, last, nextDayOffset);
    if (actualEnd !== null && actualEnd - actualStart === duration * 60_000) {
      return { kind: 'slot', day, start: wallTime(minute), end: wallTime(last) };
    }
  }
  return null;
}

export function findStudySlot(
  hours: StudyHours, blocks: readonly StudyBlock[], duration: number, byDate: string, now: Date,
): SlotResult {
  if (!Number.isInteger(duration) || duration < 5 || duration > 120) return { kind: 'invalid-duration' };
  if (byDate !== '' && !isLocalDay(byDate)) return { kind: 'invalid-date' };
  const opens = minutesOf(hours.start);
  const closes = minutesOf(hours.end);
  const ordered = orderedStudyBlocks(blocks);
  // Compare manual blocks in local wall time. Never start in a partially elapsed minute.
  const currentMinute = now.getHours() * 60 + now.getMinutes() +
    (now.getSeconds() !== 0 || now.getMilliseconds() !== 0 ? 1 : 0);

  for (let offset = 0; offset < 7; offset++) {
    const day = localDay(now, offset);
    if (byDate && day > byDate) break;
    const nextDayOffset = new Date(`${localDay(now, offset + 1)}T12:00:00`).getTimezoneOffset();
    let cursor = offset === 0 ? Math.max(opens, currentMinute) : opens;
    for (const block of ordered) {
      if (block.day !== day) continue;
      const end = minutesOf(block.end);
      if (end <= cursor) continue;
      // Half-open intervals: a suggestion may end exactly as a saved block begins.
      const before = firstValidGap(day, cursor, Math.min(closes, minutesOf(block.start)), duration, nextDayOffset);
      if (before) return before;
      cursor = end;
      if (cursor >= closes) break;
    }
    const remaining = firstValidGap(day, cursor, closes, duration, nextDayOffset);
    if (remaining) return remaining;
  }
  return { kind: 'no-fit' };
}

export function wireStudySlot(panel: HTMLElement, prepare: PrepareSlot) {
  const form = panel.querySelector<HTMLFormElement>('#study-slot-form');
  const fieldset = form?.querySelector('fieldset');
  const duration = form?.querySelector<HTMLInputElement>('[name=duration]');
  const by = form?.querySelector<HTMLInputElement>('[name=by]');
  const status = panel.querySelector<HTMLElement>('#study-slot-status');
  const details = panel.querySelector<HTMLAnchorElement>('#study-slot-details');
  const use = panel.querySelector<HTMLButtonElement>('#study-slot-use');
  if (!form || !fieldset || !duration || !by || !status || !details || !use) return null;
  let hours: StudyHours | null | undefined;
  let blocks: StudyBlock[] | undefined;
  let unavailable = false;
  let shownSlot: ProposedSlot | null = null;

  const message = (text: string, proposal: ProposedSlot | null = null, showDetails = proposal !== null) => {
    shownSlot = proposal;
    status.textContent = text;
    details.hidden = !showDetails;
    use.hidden = proposal === null;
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
    if (panel.hidden || fieldset.disabled || !hours || blocks === undefined) return;
    const now = new Date();
    const result = findStudySlot(hours, blocks, duration.valueAsNumber, by.value, now);
    if (result.kind === 'slot') {
      const checked = wallTime(now.getHours() * 60 + now.getMinutes());
      message(`${result.day} · ${result.start}–${result.end} local time. Checked ${localDay(now)} at ${checked}. Nothing was added.`, result);
    } else if (result.kind === 'no-fit') {
      message('No slot fits your saved hours, study blocks and selected dates in the next seven days.');
    } else if (result.kind === 'invalid-date') {
      message('Choose a valid local date.');
    } else {
      message('Choose a duration between 5 and 120 whole minutes.');
    }
  });

  use.addEventListener('click', () => {
    if (!shownSlot || panel.hidden || fieldset.disabled || !hours || blocks === undefined) return;
    const current = findStudySlot(hours, blocks, duration.valueAsNumber, by.value, new Date());
    if (current.kind !== 'slot' || current.day !== shownSlot.day ||
      current.start !== shownSlot.start || current.end !== shownSlot.end) {
      // Keep the jump link and move focus before hiding the now-stale action.
      details.focus();
      message('This suggestion is no longer current. Find a slot again. Nothing was added.', null, true);
      return;
    }
    const outcome = prepare(current);
    if (outcome === 'prepared') {
      message('Times copied to the manual form. Nothing was added.', null, true);
    } else if (outcome === 'dirty') {
      message('Your manual form already has unsaved changes. Nothing was changed. Finish or clear it, then find a slot again.',
        null, true);
    } else {
      message('The manual study block form is unavailable. Nothing was changed.', current);
    }
  });

  return {
    reset(visible: boolean) {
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
