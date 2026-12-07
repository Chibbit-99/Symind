import { MAX_PILOT_CALENDAR_ITEMS } from '../../../packages/shared/src/calendar.ts';
import { prioritizeCanvasRecords } from './canvas-cache.ts';
import type { CanvasRecord } from './canvas-snapshot.ts';

const maxNotices = 12;
const maxSeenDeadlines = 192;
const maxPreviousDueBytes = 4608;
type DeadlineDue = Pick<CanvasRecord['when'], 'kind' | 'value'>;
type PreviousDueScope = {
  dueById: ReadonlyMap<string, DeadlineDue>;
  projectedIds: ReadonlySet<string>;
};

function canonicalDue(kind: unknown, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const date = kind === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!date && !(kind === 'instant' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && (date ? new Date(ms).toISOString().slice(0, 10) : new Date(ms).toISOString()) === value;
}

export function readPreviousCanvasDues(raw: string | null, lastSuccess: number | null) {
  if (!raw || raw.length > maxPreviousDueBytes || lastSuccess === null ||
      new TextEncoder().encode(raw).length > maxPreviousDueBytes) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(value) || value.length !== 2 || value[0] !== lastSuccess ||
      !Number.isSafeInteger(lastSuccess) || lastSuccess <= 0 || !Array.isArray(value[1]) ||
      value[1].length > MAX_PILOT_CALENDAR_ITEMS) return null;
  const result = new Map<string, DeadlineDue>();
  for (const entry of value[1]) {
    if (!Array.isArray(entry) || entry.length !== 3) return null;
    const [uid, kind, due] = entry;
    if (typeof uid !== 'string' || !/^event-(?:assignment|assignment-override|sub-assignment)-[0-9]{1,20}$/.test(uid) ||
        result.has(uid) || (kind !== 'date' && kind !== 'instant') || !canonicalDue(kind, due)) return null;
    result.set(uid, { kind, value: due });
  }
  return result;
}

export function previousCanvasDuePayload(records: CanvasRecord[], observedAt: number) {
  if (records.length > MAX_PILOT_CALENDAR_ITEMS) return null;
  // Called only for a successful, strictly admitted pilot snapshot.
  const dues = records.flatMap(({ uid, kind, when, sourceUrl }) =>
    kind === 'deadline' && sourceUrl && when.kind !== 'floating' ? [[uid, when.kind, when.value]] : []);
  const result = JSON.stringify([observedAt, dues]);
  return new TextEncoder().encode(result).length <= maxPreviousDueBytes ? result : null;
}

export function rememberCanvasDeadlines(latest: CanvasRecord[], prior: ReadonlySet<string> | null) {
  const current = latest.filter(record => record.kind === 'deadline' && record.sourceUrl).map(record => record.uid);
  return [...new Set([...current, ...(prior ?? [])])].slice(0, maxSeenDeadlines);
}
type Notice = { key: string; title: string; url: string | null };

function civilDates(lastSuccess: number, observed: number, timeZone: string) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, calendar: 'gregory',
    numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = (time: number) => {
    const parts = format.formatToParts(time);
    return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
  };
  return { before: day(lastSuccess), after: day(observed) };
}

export function canvasDeadlineNotices(previous: CanvasRecord[], latest: CanvasRecord[],
  lastSuccess: number, observed: number, timeZone: string, sameSchedule = true, known: ReadonlySet<string> | null = null,
  previousDues: PreviousDueScope | null = null) {
  const byId = new Map(previous.map(record => [record.uid, record]));
  const moved = new Set<string>();
  const passed = new Set<string>();
  const added = new Set<string>();
  let days: ReturnType<typeof civilDates> | null = null;
  const candidates = latest.filter(record => {
    const prior = byId.get(record.uid);
    if (!record.sourceUrl || record.kind !== 'deadline') return false;
    if (prior?.kind !== 'deadline') {
      // Only a proven move into the current projection; this fallback cannot infer a pass or a new item.
      const old = sameSchedule && !prior && known?.has(record.uid) && previousDues?.projectedIds.has(record.uid) ?
        previousDues.dueById.get(record.uid) : undefined;
      if (old) {
        if (old.kind === record.when.kind && old.value === record.when.value) return false;
        moved.add(record.uid);
        return true;
      }
      if (!known || known.has(record.uid)) return false;
      if (record.when.kind === 'date') days ??= civilDates(lastSuccess, observed, timeZone);
      const upcoming = record.when.kind === 'date' && days ? record.when.value >= days.after :
        record.when.kind === 'instant' && Date.parse(record.when.value) >= observed;
      if (!upcoming) return false;
      added.add(record.uid);
      return true;
    }
    if (prior.when.kind !== record.when.kind || prior.when.value !== record.when.value) {
      moved.add(record.uid);
      return true;
    }
    // The old schedule may interpret an all-day deadline in a different zone.
    // After a schedule edit, establish a new civil-day baseline instead.
    if (record.when.kind === 'date') {
      if (!sameSchedule) return false;
      days ??= civilDates(lastSuccess, observed, timeZone);
    }
    const due = record.when.kind === 'instant' ? Date.parse(record.when.value) : NaN;
    const crossed = record.when.kind === 'date' && days ?
      days.before <= record.when.value && record.when.value < days.after :
      lastSuccess <= due && due < observed;
    if (crossed) passed.add(record.uid);
    return crossed;
  });
  const newNearTerm = new Set(added.size ? prioritizeCanvasRecords(candidates.filter(record => added.has(record.uid)),
    observed, timeZone, true).map(record => record.uid) : []);
  const ranked = prioritizeCanvasRecords(candidates.filter(record => !added.has(record.uid) || newNearTerm.has(record.uid)),
    observed, timeZone);
  const overflow = ranked.length > maxNotices ? ranked.length - (maxNotices - 1) : 0;
  const notices: Notice[] = ranked.slice(0, overflow ? maxNotices - 1 : maxNotices).map(item => ({
    // Move notifications preserve their previously stored identifier shape.
    key: moved.has(item.uid) ? item.uid : added.has(item.uid) ? `added:${item.uid}` : `passed:${item.uid}`,
    title: moved.has(item.uid) ? `Deadline moved: ${item.title}` : added.has(item.uid) ?
      `New Canvas deadline: ${item.title}` : `Due date passed: ${item.title}`,
    url: item.sourceUrl,
  }));
  if (overflow) notices.push({ key: 'moved-deadline-overflow', url: null, title: passed.size || newNearTerm.size ?
    `${overflow} other deadline updates. Check your Canvas calendar for details.` :
    `${overflow} other deadlines moved. Check your Canvas calendar for details.` });
  const kinds = Number(Boolean(moved.size)) + Number(Boolean(passed.size)) + Number(Boolean(newNearTerm.size));
  return { notices, summary: kinds > 1 ? 'deadline_updates' : moved.size ? 'deadline_moved' :
    passed.size ? 'deadline_passed' : newNearTerm.size ? 'deadline_added' : 'no_change' };
}
