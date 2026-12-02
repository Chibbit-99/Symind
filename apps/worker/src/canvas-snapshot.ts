import { CalendarBudgetError, MAX_PILOT_CALENDAR_BYTES, MAX_SNAPSHOT_BYTES, parseCalendarSnapshot } from '../../../packages/shared/src/calendar.ts';
import type { CalendarTime } from '../../../packages/shared/src/calendar.ts';
import { canvasOrigin, unsealCanvasUrl } from './canvas-config.ts';
import type { CanvasEnv } from './canvas-config.ts';

export type CanvasSnapshotProfile = 'standard' | 'pilot';
type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type CanvasRecord = { uid: string; title: string; kind: 'event' | 'deadline'; when: CalendarTime; sourceUrl: string | null };
type Failure = 'configuration' | 'unavailable' | 'rate_limited' | 'rejected' | 'too_large' | 'invalid_calendar';
export type Snapshot = { ok: true; records: CanvasRecord[] } | { ok: false; reason: Failure };
const fail = (reason: Failure): Snapshot => ({ ok: false, reason });

export function canvasSource(raw: string | null, origin: string): { href: string; type: string; id: string } | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  const tag = /^#(assignment|calendar_event)_([0-9]{1,20})$/.exec(url.hash);
  if (url.origin !== origin || url.username || url.password || url.pathname !== '/calendar' || !tag?.[1] || !tag[2]) return null;
  const clean = new URL('/calendar', origin);
  for (const [name, pattern] of [['include_contexts', /^(?:course|user|group)_[0-9]+$/],
    ['month', /^(?:0[1-9]|1[0-2])$/], ['year', /^[1-9][0-9]{3}$/]] as const) {
    const values = url.searchParams.getAll(name);
    if (values.length === 1 && values[0] && pattern.test(values[0])) clean.searchParams.set(name, values[0]);
  }
  clean.hash = url.hash;
  return { href: clean.href, type: tag[1], id: tag[2] };
}

async function cappedBody(response: Response, stop: AbortController, byteLimit: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array(0);
  const max = new Uint8Array(byteLimit);
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return max.subarray(0, size);
      if (size + value.byteLength > max.byteLength) {
        stop.abort();
        return null;
      }
      max.set(value, size);
      size += value.byteLength;
    }
  } finally {
    if (stop.signal.aborted) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function collect(url: string, origin: string, transport: Transport, stop: AbortController,
  profile: CanvasSnapshotProfile): Promise<Snapshot> {
  const byteLimit = profile === 'pilot' ? MAX_PILOT_CALENDAR_BYTES : MAX_SNAPSHOT_BYTES;
  const response = await transport(url, {
    method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store',
    headers: { Accept: 'text/calendar' }, signal: stop.signal,
  });
  const reject = (reason: Failure) => {
    stop.abort();
    void response.body?.cancel().catch(() => {});
    return fail(reason);
  };
  if (response.status === 429) return reject('rate_limited');
  if (response.status >= 500) return reject('unavailable');
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) return reject('rejected');
  const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  // Some Canvas versions render the iCalendar response as plain text.
  if (type !== 'text/calendar' && type !== 'text/plain') return reject('invalid_calendar');
  const size = response.headers.get('Content-Length');
  if (size && (!/^\d+$/.test(size) || Number(size) > byteLimit)) return reject('too_large');
  const bytes = await cappedBody(response, stop, byteLimit);
  if (!bytes) return fail('too_large');
  try {
    const parsed = parseCalendarSnapshot(bytes, profile);
    // A partially understood provider snapshot must not become the new authoritative baseline.
    if (parsed.skipped) return fail('invalid_calendar');
    const unique = new Set<string>();
    const records: CanvasRecord[] = [];
    for (const item of parsed.items) {
      if (item.when.kind === 'floating' || unique.has(item.uid)) return fail('invalid_calendar');
      unique.add(item.uid);
      const source = canvasSource(item.sourceUrl, origin);
      const assignment = /^event-(assignment|assignment-override|sub-assignment)-([0-9]{1,20})$/.exec(item.uid);
      const deadline = item.kind === 'event' && source?.type === 'assignment' && assignment &&
        (assignment[1] !== 'assignment' || assignment[2] === source.id);
      records.push({ uid: item.uid, title: item.title, kind: deadline ? 'deadline' : 'event',
        when: item.when, sourceUrl: source?.href ?? null });
    }
    return { ok: true, records };
  } catch (error) { return fail(error instanceof CalendarBudgetError ? 'too_large' : 'invalid_calendar'); }
}

// Internal only. A scheduled runner may use the conservative pilot admission profile.
export async function readCanvasSnapshot(sealed: string, env: CanvasEnv,
  transport: Transport = fetch, timeoutMs = 8000, profile: CanvasSnapshotProfile = 'standard'): Promise<Snapshot> {
  const origin = canvasOrigin(env.CANVAS_ORIGIN);
  const url = origin && await unsealCanvasUrl(sealed, env);
  if (!origin || !url) return fail('configuration');
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Snapshot>(resolve => {
    timer = setTimeout(() => { stop.abort(); resolve(fail('unavailable')); }, timeoutMs);
  });
  try { return await Promise.race([timeout, collect(url, origin, transport, stop, profile)]); }
  catch { return fail('unavailable'); }
  finally { clearTimeout(timer); }
}

export function movedDeadlines(previous: CanvasRecord[], current: CanvasRecord[]): CanvasRecord[] {
  const byId = new Map(previous.map(item => [item.uid, item]));
  return current.filter(item => {
    const old = byId.get(item.uid);
    return item.kind === 'deadline' && old?.kind === 'deadline' &&
      (old.when.kind !== item.when.kind || old.when.value !== item.when.value);
  });
}
