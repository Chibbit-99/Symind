/** Bounded iCalendar subset for one-time import. This module never fetches or stores data. */
export const MAX_CALENDAR_BYTES = 256 * 1024;
export const MAX_CALENDAR_ITEMS = 250;
const MAX_LINE = 8192;
export const MAX_SNAPSHOT_BYTES = 512 * 1024;
const MAX_SNAPSHOT_ITEMS = 1200;
export const MAX_PILOT_CALENDAR_BYTES = 24 * 1024;
export const MAX_PILOT_CALENDAR_ITEMS = 48;
export const MAX_PILOT_NAMED_DATES = 4;
export class CalendarBudgetError extends Error {}
type Limits = { bytes: number; items: number; lines: number; strict: boolean; namedDates?: number };
const PREVIEW_LIMITS = { bytes: MAX_CALENDAR_BYTES, items: MAX_CALENDAR_ITEMS, lines: 16000, strict: false };
const SNAPSHOT_LIMITS = { bytes: MAX_SNAPSHOT_BYTES, items: MAX_SNAPSHOT_ITEMS, lines: 32000, strict: true };

const PILOT_LIMITS: Limits = {
  bytes: MAX_PILOT_CALENDAR_BYTES, items: MAX_PILOT_CALENDAR_ITEMS, lines: 1024,
  strict: true, namedDates: MAX_PILOT_NAMED_DATES,
};

export type CalendarTime =
  | { kind: 'date'; value: string }
  | { kind: 'floating'; value: string }
  | { kind: 'instant'; value: string; timeZone: string };
export type CalendarItem = {
  uid: string;
  kind: 'event' | 'deadline';
  title: string;
  when: CalendarTime;
  sourceUrl: string | null;
  sequence: number;
};
type Property = { value: string; parameters: ReadonlyMap<string, string> };
const noParameters = new Map<string, string>();
export type CalendarPreview = { items: CalendarItem[]; skipped: number };
type Instant = Extract<CalendarTime, { kind: 'instant' }>;
export type CalendarPreviewItem = CalendarItem & {
  explicitUtcEnd?: Instant; explicitNamedEnd?: Instant; allDayLastDate?: string;
  /** Preview only: exact UTC end computed from a positive whole-minute DURATION. */
  utcDurationEnd?: Instant;
  /** Preview only: explicitly transparent, or an unusable TRANSP declaration. */
  noAvailability?: true;
};
type BrowserCalendarPreview = { items: CalendarPreviewItem[]; skipped: number };

function unfold(bytes: Uint8Array, limits: Limits): string[] {
  if (bytes.length > limits.bytes) throw new CalendarBudgetError(`Choose a calendar file of ${limits.bytes / 1024} KiB or less.`);
  // Unfold bytes before UTF-8 decoding: even a multibyte character may straddle a fold.
  let joined: Uint8Array | null = null;
  let written = 0;
  let from = 0;
  let logicalLines = 1;
  for (let lf = bytes.indexOf(10); lf !== -1; lf = bytes.indexOf(10, lf + 1)) {
    if (bytes[lf + 1] !== 32 && bytes[lf + 1] !== 9) {
      if (++logicalLines > limits.lines) throw new CalendarBudgetError('This calendar file has too many lines or a line is too long.');
      continue;
    }
    joined ??= new Uint8Array(bytes.length);
    const end = lf > from && bytes[lf - 1] === 13 ? lf - 1 : lf;
    joined.set(bytes.subarray(from, end), written);
    written += end - from;
    from = lf + 2;
  }
  if (joined) joined.set(bytes.subarray(from), written);
  const unfolded = joined ? joined.subarray(0, written + bytes.length - from) : bytes;
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(unfolded); }
  catch { throw new Error('Calendar files must be UTF-8.'); }
  const lines = source.split(/\r?\n/);
  if (lines.some(line => line.length > MAX_LINE)) {
    throw new CalendarBudgetError('This calendar file has too many lines or a line is too long.');
  }
  return lines;
}

function property(line: string): [string, Property] {
  const colon = line.indexOf(':');
  const param = line.indexOf(';');
  if (colon > 0 && (param === -1 || param > colon)) {
    const name = line.slice(0, colon).toUpperCase();
    if (/^[A-Z0-9-]+$/.test(name)) return [name, { value: line.slice(colon + 1), parameters: noParameters }];
    throw new Error('The calendar contains an invalid content line.');
  }
  const tokens: string[] = [];
  let last = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') quoted = !quoted;
    if (quoted) continue;
    if (ch !== ';' && ch !== ':') continue;
    tokens.push(line.slice(last, i));
    last = i + 1;
    if (ch === ':') {
      const name = tokens.shift()?.toUpperCase();
      if (!name || !/^[A-Z0-9-]+$/.test(name)) break;
      const parameters = new Map<string, string>();
      for (const parameter of tokens) {
        const match = /^([a-z0-9-]+)=(?:"([^"]*)"|([^"]+))$/i.exec(parameter);
        if (!match?.[1]) {
          if (/^(TZID|VALUE)=/i.test(parameter)) throw new Error('A calendar date has an invalid parameter.');
          continue;
        }
        const key = match[1].toUpperCase();
        if (parameters.has(key)) throw new Error('A calendar property repeats a parameter.');
        parameters.set(key, match[2] ?? match[3] ?? '');
      }
      return [name, { value: line.slice(last), parameters }];
    }
  }
  throw new Error('The calendar contains an invalid content line.');
}

function utcFields(value: string): number | null {
  const time = /^([0-9]{4})([0-9]{2})([0-9]{2})(?:T([0-9]{2})([0-9]{2})([0-9]{2}))?$/.exec(value);
  if (!time || Number(time[1]) < 1000) return null;
  const year = Number(time[1]);
  const month = Number(time[2]) - 1;
  const day = Number(time[3]);
  const hour = Number(time[4] ?? 0);
  const minute = Number(time[5] ?? 0);
  const second = Number(time[6] ?? 0);
  if (month < 0 || month > 11 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(Date.UTC(year, month, day, hour, minute, second));
  return date.getUTCDate() === day ? date.getTime() : null;
}

function moments(maxNamedDates?: number) {
  let namedDates = 0;
  const formatters = new Map<string, Intl.DateTimeFormat | null>();
  return (field: Property, unique = false): CalendarTime | null => {
    const zone = field.parameters.get('TZID');
    if (zone && maxNamedDates !== undefined && ++namedDates > maxNamedDates) {
      throw new CalendarBudgetError('This calendar exceeds the named-time-zone allowance.');
    }
    if (zone === '' || zone?.includes(',')) return null;
    const type = field.parameters.get('VALUE')?.toUpperCase();
    const utc = field.value.endsWith('Z');
    const raw = utc ? field.value.slice(0, -1) : field.value;
    const wall = utcFields(raw);
    if (wall === null) return null;
    const iso = new Date(wall).toISOString();
    if (raw.length === 8) {
      return type === 'DATE' && !zone && !utc ? { kind: 'date', value: iso.slice(0, 10) } : null;
    }
    if (type && type !== 'DATE-TIME') return null;
    if (utc) return zone ? null : { kind: 'instant', value: iso, timeZone: 'UTC' };
    if (!zone) return { kind: 'floating', value: iso.slice(0, 19) };
    if (!formatters.has(zone)) {
      if (formatters.size >= 16 || !/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(zone)) return null;
      try {
        formatters.set(zone, new Intl.DateTimeFormat('en-GB', {
          timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
          day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
        }));
      } catch { formatters.set(zone, null); }
    }
    const formatter = formatters.get(zone);
    if (!formatter) return null;
    const local = (timestamp: number) => {
      const pieces = new Map(formatter.formatToParts(timestamp).map(part => [part.type, part.value]));
      return utcFields(`${pieces.get('year')}${pieces.get('month')}${pieces.get('day')}T${pieces.get('hour')}${pieces.get('minute')}${pieces.get('second')}`);
    };
    const day = 86_400_000;
    const candidates: number[] = [];
    for (const probe of [wall - day, wall, wall + day]) {
      const projected = local(probe);
      if (projected === null) continue;
      const candidate = wall - (projected - probe);
      if (local(candidate) === wall) candidates.push(candidate);
    }
    // The imported start keeps the established earlier-occurrence fallback, but
    // explicitly timed preview exclusions must not pick a side of a fold.
    return candidates.length && (!unique || candidates.every(candidate => candidate === candidates[0])) ? {
      kind: 'instant', value: new Date(Math.min(...candidates)).toISOString(), timeZone: zone,
    } : null;
  };
}

// The bounded elapsed subset avoids calendar-day, floating and named-zone arithmetic.
function utcEndFromDuration(start: Instant, duration: Property): Instant | undefined {
  if (start.timeZone !== 'UTC' || duration.parameters.size) return undefined;
  const elapsed = /^\+?PT(?:(\d{1,4})H)?(?:(\d{1,4})M)?$/i.exec(duration.value);
  if (!elapsed || (!elapsed[1] && !elapsed[2])) return undefined;
  const minutes = Number(elapsed[1] ?? 0) * 60 + Number(elapsed[2] ?? 0);
  if (minutes < 1 || minutes > 1440) return undefined;
  const end = new Date(Date.parse(start.value) + minutes * 60_000);
  return end.getUTCFullYear() <= 9999 ? { kind: 'instant', value: end.toISOString(), timeZone: 'UTC' } : undefined;
}

function lastIncludedDay(end: Property, start: string): string | undefined {
  if (end.parameters.get('VALUE')?.toUpperCase() !== 'DATE' || end.parameters.has('TZID') ||
    !/^[0-9]{8}$/.test(end.value)) return undefined;
  const time = utcFields(end.value);
  if (time === null) return undefined;
  // iCalendar DTEND excludes that civil day. UTC arithmetic never depends on a time zone or DST.
  const day = new Date(time);
  day.setUTCDate(day.getUTCDate() - 1);
  const last = day.toISOString().slice(0, 10);
  return last >= start ? last : undefined;
}

function sourceLink(value: string | undefined): string | null {
  if (!value || value.length > 2048 || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : null;
  } catch { return null; }
}

const fields = new Set(['UID', 'SEQUENCE', 'SUMMARY', 'URL', 'DTSTART', 'DUE', 'STATUS',
  'RRULE', 'RDATE', 'EXDATE', 'EXRULE', 'RECURRENCE-ID']);
const recurrenceFields = ['RRULE', 'RDATE', 'EXDATE', 'EXRULE', 'RECURRENCE-ID'];

export function previewCalendar(bytes: Uint8Array): BrowserCalendarPreview {
  return parseCalendar(bytes, PREVIEW_LIMITS, true);
}

export function parseCalendarSnapshot(bytes: Uint8Array, profile: 'standard' | 'pilot' = 'standard'): CalendarPreview {
  return parseCalendar(bytes, profile === 'pilot' ? PILOT_LIMITS : SNAPSHOT_LIMITS);
}

function parseCalendar(bytes: Uint8Array, limits: Limits, includeExplicitEnd = false): BrowserCalendarPreview {
  const stack: string[] = [];
  const byId = new Map<string, {
    sequence: number; item: CalendarItem | null; inactive: boolean; ambiguous?: boolean;
    explicitUtcEnd?: Instant; explicitNamedEnd?: Instant; utcDurationEnd?: Instant;
    allDayLastDate?: string; noAvailability?: true;
  }>();
  const parseMoment = moments(limits.namedDates);
  let current: {
    fields: Map<string, Property>; duplicate: boolean; end?: Property | null; duration?: Property | null;
    transparency?: Property | null;
  } | null = null;
  let rootSeen = false;
  let embeddedTimeZone = false;
  let version = false;
  let examined = 0;
  let skipped = 0;
  for (const line of unfold(bytes, limits)) {
    if (!line) continue;
    const [key, field] = property(line);
    if (key === 'BEGIN') {
      const component = field.value.toUpperCase();
      if (!/^[A-Z0-9-]+$/.test(component) || stack.length >= 8 ||
        ((!stack.length || component === 'VCALENDAR') &&
        (rootSeen || component !== 'VCALENDAR'))) throw new Error('Choose a single iCalendar export.');
      if (!stack.length) rootSeen = true;
      if (includeExplicitEnd && component === 'VTIMEZONE') embeddedTimeZone = true;
      stack.push(component);
      if (stack.length === 2 && (component === 'VEVENT' || component === 'VTODO')) {
        if (++examined > limits.items) throw new CalendarBudgetError(`Choose a calendar with at most ${limits.items} events or tasks.`);
        current = { fields: new Map(), duplicate: false };
      }
    } else if (key === 'END') {
      const component = field.value.toUpperCase();
      if (stack.pop() !== component) throw new Error('The calendar has an incomplete component.');
      if (stack.length !== 1 || !current) continue;
      const entry = current;
      current = null;
      const get = (name: string) => entry.fields.get(name)?.value;
      const uid = get('UID');
      const sequenceText = get('SEQUENCE') ?? '0';
      const sequence = Number(sequenceText);
      if (entry.duplicate || !uid || uid.length > 512 || /[\s\p{Cc}]/u.test(uid) ||
        !/^\d{1,10}$/.test(sequenceText) || sequence > 2147483647 ||
        recurrenceFields.some(name => entry.fields.has(name))) {
        skipped++;
        continue;
      }
      const kind = component === 'VTODO' ? 'deadline' : 'event';
      const date = entry.fields.get(kind === 'event' ? 'DTSTART' : 'DUE');
      const status = get('STATUS')?.toUpperCase();
      const inactive = status === 'CANCELLED' || status === 'COMPLETED';
      const when = date && parseMoment(date);
      const title = get('SUMMARY')?.replace(/\\([nN,;\\])/g, (_, ch: string) =>
        ch === 'n' || ch === 'N' ? ' ' : ch).replace(/\s+/g, ' ').trim().slice(0, 240);
      const item: CalendarItem | null = !inactive && when ? {
        uid, kind, when, title: title || 'Untitled', sourceUrl: sourceLink(get('URL')), sequence,
      } : null;
      // An absent TRANSP defaults to OPAQUE; an explicit declaration
      // that isn't an unambiguous OPAQUE must not consume planner time.
      const transparency = entry.transparency;
      const noAvailability = transparency !== undefined &&
        (transparency === null || transparency.parameters.size > 0 || transparency.value.toUpperCase() !== 'OPAQUE');
      const end = entry.duration === undefined ? entry.end : null;
      const utcDurationEnd = item?.kind === 'event' && item.when.kind === 'instant' &&
        date?.value.endsWith('Z') && entry.end === undefined && entry.duration
        ? utcEndFromDuration(item.when, entry.duration) : undefined;
      // Timed ends and explicitly bounded all-day spans are preview-only.
      const endTime = item?.when.kind === 'instant' &&
        date?.value.endsWith('Z') && end?.value.endsWith('Z') ? parseMoment(end) : null;
      const explicitUtcEnd = endTime?.kind === 'instant' && when?.kind === 'instant' &&
        endTime.value > when.value ? endTime : undefined;
      const zone = date?.parameters.get('TZID');
      // Same explicitly named IANA zone at both ends. Do not interpret floating
      // values, use embedded zone definitions, or select one occurrence of a fold.
      const namedEnd = end && date && item?.when.kind === 'instant' && zone?.includes('/') &&
        end.parameters.get('TZID') === zone && parseMoment(date, true)?.kind === 'instant'
        ? parseMoment(end, true) : null;
      const explicitNamedEnd = namedEnd?.kind === 'instant' && when?.kind === 'instant' &&
        namedEnd.value > when.value ? namedEnd : undefined;
      // An all-day VEVENT with neither DTEND nor DURATION lasts one date.
      // Never apply that default to present but conflicting or invalid ends.
      const allDayLastDate = includeExplicitEnd && item?.kind === 'event' && item.when.kind === 'date' && entry.duration === undefined
        ? entry.end === undefined ? item.when.value : entry.end ? lastIncludedDay(entry.end, item.when.value) : undefined
        : undefined;

      const id = `${kind}:${uid}`;
      const previous = byId.get(id);
      if (!previous || previous.sequence < sequence) {
        byId.set(id, { sequence, item, inactive, ...(explicitUtcEnd ? { explicitUtcEnd } : {}),
          ...(explicitNamedEnd ? { explicitNamedEnd } : {}), ...(utcDurationEnd ? { utcDurationEnd } : {}),
          ...(allDayLastDate ? { allDayLastDate } : {}),
          ...(noAvailability ? { noAvailability: true } : {}) });
      } else if (previous.sequence === sequence) {
        if (previous.inactive !== inactive ||
          (!inactive && JSON.stringify(previous.item) !== JSON.stringify(item))) previous.ambiguous = true;
        // Conflicting end fields alone invalidate the end, not the base event.
        if (previous.explicitUtcEnd?.value !== explicitUtcEnd?.value) delete previous.explicitUtcEnd;
        if (previous.explicitNamedEnd?.value !== explicitNamedEnd?.value) delete previous.explicitNamedEnd;
        if (previous.utcDurationEnd?.value !== utcDurationEnd?.value) delete previous.utcDurationEnd;
        if (previous.allDayLastDate !== allDayLastDate) delete previous.allDayLastDate;
        if (noAvailability) previous.noAvailability = true;
      }
    } else if (!stack.length) {
      throw new Error('Choose a single iCalendar export.');
    } else if (limits.strict && stack.length === 1 && key === 'VERSION') {
      if (version || field.value !== '2.0' || field.parameters.size) throw new Error('Unsupported calendar version.');
      version = true;
    } else if (includeExplicitEnd && stack.length === 2 && stack[1] === 'VEVENT' && current &&
      (key === 'DTEND' || key === 'DURATION' || key === 'TRANSP')) {
      if (key === 'DURATION') current.duration = current.duration === undefined && /^DURATION:/i.test(line) ? field : null;
      else if (key === 'TRANSP') current.transparency = current.transparency === undefined ? field : null;
      else current.end = current.end === undefined ? field : null;
    } else if (stack.length === 2 && current && fields.has(key)) {
      if (current.fields.has(key) && !recurrenceFields.includes(key)) current.duplicate = true;
      current.fields.set(key, field);
    }
  }
  if (!rootSeen || stack.length || (limits.strict && !version)) throw new Error('The calendar file is incomplete or not an iCalendar export.');
  const items: CalendarPreviewItem[] = [];
  for (const row of byId.values()) {
    if (!row.item || row.ambiguous) skipped++;
    else {
      const item: CalendarPreviewItem = row.noAvailability ? { ...row.item, noAvailability: true } : row.item;
      if (row.explicitUtcEnd) items.push({ ...item, explicitUtcEnd: row.explicitUtcEnd });
      else if (row.utcDurationEnd) items.push({ ...item, utcDurationEnd: row.utcDurationEnd });
      else if (row.explicitNamedEnd && !embeddedTimeZone) items.push({ ...item, explicitNamedEnd: row.explicitNamedEnd });
      else if (row.allDayLastDate) items.push({ ...item, allDayLastDate: row.allDayLastDate });
      else items.push(item);
    }
  }
  return { items, skipped };
}
