import { isLocalDay } from './planner-store.ts';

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
