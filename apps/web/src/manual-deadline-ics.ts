import { isLocalDay, localDay, MAX_WEEK_DEADLINES, validateStudyHours } from './planner-store.ts';
import type { StudyBlock } from './planner-store.ts';
import { checkedInstant } from './study-slot.ts';

export const MAX_DEADLINES_PER_ICS = 10;
export type CalendarMarker = { title: string; dueDate: string };
const encoder = new TextEncoder();
const uidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isCalendarMarker({ title, dueDate }: CalendarMarker): boolean {
  return typeof title === 'string' && title.length <= 160 && title.trim() !== '' &&
    !/[\p{Cc}\p{Cs}]/u.test(title.replace(/[\r\n]/g, '')) &&
    typeof dueDate === 'string' && isLocalDay(dueDate);
}

function escaped(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/[,;]/g, char => '\\' + char).replace(/\r\n|\r|\n/g, '\\n');
}

function fold(line: string): string {
  const parts = [];
  let current = '';
  let octets = 0;
  for (const point of line) {
    const bytes = encoder.encode(point).byteLength;
    if (octets + bytes > 75) {
      parts.push(current);
      current = ' ';
      octets = 1;
    }
    current += point;
    octets += bytes;
  }
  return [...parts, current].join('\r\n');
}

// getRandomValues is also available in insecure browser contexts. Never substitute Math.random.
export function newCalendarMarkerUid(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const version = bytes[6] ?? 0;
  const variant = bytes[8] ?? 0;
  bytes[6] = (version & 0x0f) | 0x40;
  bytes[8] = (variant & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function buildManualDeadlineIcs(
  markers: readonly CalendarMarker[], preparedAt: Date, makeUid: () => string = newCalendarMarkerUid,
): string {
  if (markers.length < 1 || markers.length > MAX_DEADLINES_PER_ICS || !markers.every(isCalendarMarker) ||
    !Number.isFinite(preparedAt.getTime()) || preparedAt.getUTCFullYear() < 1000 || preparedAt.getUTCFullYear() > 9999) {
    throw new Error('Choose up to ten valid manual deadlines.');
  }
  // DATE with no end or duration is one day under RFC 5545. No local time or zone is inferred.
  const stamp = preparedAt.toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const calendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Symind//Manual deadline markers//EN'];
  const seen = new Set<string>();
  for (const { title, dueDate } of markers) {
    const uid = makeUid();
    if (!uidPattern.test(uid) || seen.has(uid)) throw new Error('Could not assign calendar marker IDs.');
    seen.add(uid);
    calendar.push('BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + stamp,
      'DTSTART;VALUE=DATE:' + dueDate.replace(/-/g, ''), 'TRANSP:TRANSPARENT', 'SUMMARY:' + escaped(title), 'END:VEVENT');
  }
  calendar.push('END:VCALENDAR', '');
  return calendar.map(fold).join('\r\n');
}

type CalendarStudyBlock = Pick<StudyBlock, 'title' | 'day' | 'start' | 'end'>;
type CalendarStudyTimes = Readonly<{ start: number; end: number; timeZone: string }>;

export function studyBlockCalendarTimes(input: CalendarStudyBlock): CalendarStudyTimes | null {
  try {
    const { day } = input;
    if (!isLocalDay(day)) return null;
    const { start, end } = validateStudyHours(input);
    const noon = new Date(day + 'T12:00:00');
    if (localDay(noon) !== day) return null;
    const offset = new Date(localDay(noon, 1) + 'T12:00:00').getTimezoneOffset();
    const minute = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const first = checkedInstant(day, minute(start), offset);
    const last = checkedInstant(day, minute(end), offset);
    if (first === null || last === null || last - first !== (minute(end) - minute(start)) * 60_000) return null;
    return { start: first, end: last, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  } catch { return null; }
}

export function prepareStudyWeekCalendar(
  blocks: readonly CalendarStudyBlock[], preparedAt: Date, makeUid: () => string = newCalendarMarkerUid,
) {
  if (!blocks.length || blocks.length > MAX_WEEK_DEADLINES || !Number.isFinite(preparedAt.getTime()) ||
      preparedAt.getUTCFullYear() < 1000 || preparedAt.getUTCFullYear() > 9999) return null;
  const stamp = (date: Date) => date.toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const stampAt = stamp(preparedAt);
  const calendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Symind//Manual study block//EN'];
  const times: CalendarStudyTimes[] = [];
  const ids = new Set<string>();
  for (const block of blocks) {
    if (!isCalendarMarker({ title: block.title, dueDate: block.day })) return null;
    const span = studyBlockCalendarTimes(block);
    if (!span) return null;
    const start = new Date(span.start);
    const end = new Date(span.end);
    if ([start, end].some(date => date.getUTCFullYear() < 1000 || date.getUTCFullYear() > 9999)) return null;
    const uid = makeUid();
    if (!uidPattern.test(uid) || ids.has(uid)) return null;
    ids.add(uid);
    times.push(span);
    calendar.push('BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + stampAt, 'DTSTART:' + stamp(start),
      'DTEND:' + stamp(end), 'TRANSP:OPAQUE', 'SUMMARY:' + escaped(block.title), 'END:VEVENT');
  }
  calendar.push('END:VCALENDAR', '');
  return { times, file: calendar.map(fold).join('\r\n') };
}

export function prepareStudyBlockCalendar(
  block: CalendarStudyBlock, preparedAt: Date, makeUid: () => string = newCalendarMarkerUid,
) {
  const calendar = prepareStudyWeekCalendar([block], preparedAt, makeUid);
  const times = calendar?.times[0];
  return times && calendar ? { times, file: calendar.file } : null;
}
