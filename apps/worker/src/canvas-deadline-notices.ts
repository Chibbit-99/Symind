import { prioritizeCanvasRecords } from './canvas-cache.ts';
import type { CanvasRecord } from './canvas-snapshot.ts';

const maxNotices = 12;
const maxSeenDeadlines = 192;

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
  lastSuccess: number, observed: number, timeZone: string, sameSchedule = true, known: ReadonlySet<string> | null = null) {
  const byId = new Map(previous.map(record => [record.uid, record]));
  const moved = new Set<string>();
  const passed = new Set<string>();
  const added = new Set<string>();
  let days: ReturnType<typeof civilDates> | null = null;
  const candidates = latest.filter(record => {
    const prior = byId.get(record.uid);
    if (!record.sourceUrl || record.kind !== 'deadline') return false;
    if (prior?.kind !== 'deadline') {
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
