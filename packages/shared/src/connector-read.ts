import { CalendarBudgetError, parseCalendarSnapshot } from './calendar.ts';
import type { ConnectorReadObservation } from './contracts.ts';

/** Passive connector data, not a grant, a credential, a tool name or a transport. */
export type ConnectorReadKind = 'calendar-events' | 'assignment-deadlines';
export type ConnectorReadScope = Readonly<{
  version: 2;
  sourceRevision: number;
  sourceId: string;
  read: ConnectorReadKind;
  startDay: string;
  endDay: string;
  referenceOrigin: string | null;
}>;

export type ConnectorSourceReference = Readonly<{ sourceId: string; itemId: string; link: string | null }>;
export type ConnectorReadRecord = Readonly<{ title: string; day: string; source: ConnectorSourceReference }>;
export type ConnectorReadError = 'temporarily-unavailable' | 'access-unavailable' | 'bad-source-data' | 'resource-limit';

type Observation = ConnectorReadObservation<string, ConnectorReadRecord>;
export type ConnectorReadReceipt = Readonly<Omit<Observation, 'records'> & {
  version: 2;
  sourceRevision: number;
  read: ConnectorReadKind;
  error: ConnectorReadError | null;
  records: readonly ConnectorReadRecord[];
}>;

const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 31;
const MAX_RECORDS = 48;
const MAX_TIME = 253_402_300_799_999; // Last millisecond of year 9999.

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return null;
  if (Reflect.ownKeys(value).length !== keys.length) return null;
  const row: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (!entry || !entry.enumerable || !('value' in entry)) return null;
    row[key] = entry.value;
  }
  return row;
}

function epoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TIME;
}

function day(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const probe = new Date(value + 'T00:00:00Z');
  return Number.isFinite(probe.getTime()) && probe.toISOString().slice(0, 10) === value;
}

function sourceId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

function sourceRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function httpsReference(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 1024 || !value.startsWith('https://') ||
      /[?#\\\s\p{Cc}\p{Cs}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    // Canonical, credential-free, default-port HTTPS with an explicit DNS-style
    // host. This does not resolve or classify the network address.
    if (url.username || url.password || url.port || (value !== url.origin && value !== url.href) ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname) ||
        /(?:^|\.)(?:local|localhost|internal)$/.test(url.hostname)) return null;
    return url;
  } catch { return null; }
}

export function parseConnectorReadScope(input: unknown): ConnectorReadScope | null {
  const row = fields(input, ['version', 'sourceId', 'sourceRevision', 'read', 'startDay', 'endDay', 'referenceOrigin']);
  if (!row || row.version !== 2 || !sourceId(row.sourceId) || !sourceRevision(row.sourceRevision) ||
      (row.read !== 'calendar-events' && row.read !== 'assignment-deadlines') ||
      !day(row.startDay) || !day(row.endDay) || row.startDay > row.endDay ||
      Date.parse(row.endDay) - Date.parse(row.startDay) >= MAX_RANGE_DAYS * DAY_MS ||
      (row.referenceOrigin !== null && (typeof row.referenceOrigin !== 'string' ||
        httpsReference(row.referenceOrigin)?.origin !== row.referenceOrigin))) return null;
  return Object.freeze({ version: 2, sourceId: row.sourceId, sourceRevision: row.sourceRevision, read: row.read,
    startDay: row.startDay, endDay: row.endDay, referenceOrigin: row.referenceOrigin });
}

function sourceRecords(input: unknown, scope: ConnectorReadScope): ConnectorReadRecord[] | null {
  if (!Array.isArray(input) || input.length > MAX_RECORDS ||
      Reflect.ownKeys(input).length !== input.length + 1) return null;
  const all: ConnectorReadRecord[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(input, i);
    const row = entry && entry.enumerable && 'value' in entry ? fields(entry.value, ['title', 'day', 'source']) : null;
    if (!row || !day(row.day) || row.day < scope.startDay || row.day > scope.endDay ||
        typeof row.title !== 'string' || row.title.length > 160 || !row.title || row.title !== row.title.trim() ||
        /[\p{Cc}\p{Cs}]/u.test(row.title)) return null;
    const ref = fields(row.source, ['sourceId', 'itemId', 'link']);
    if (!ref || ref.sourceId !== scope.sourceId || typeof ref.itemId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(ref.itemId) || ids.has(ref.itemId)) return null;
    const link = ref.link === null ? null : httpsReference(ref.link);
    if (ref.link !== null && (!link || link.origin !== scope.referenceOrigin)) return null;
    ids.add(ref.itemId);
    all.push({ title: row.title, day: row.day,
      source: { sourceId: scope.sourceId, itemId: ref.itemId, link: link?.href ?? null } });
  }
  return all;
}

/** The supplied scope must be obtained and authorized independently of the report. */
export function parseConnectorReadReceipt(input: unknown, scope: ConnectorReadScope): ConnectorReadReceipt | null {
  const reviewed = parseConnectorReadScope(scope);
  const row = fields(input, ['version', 'sourceId', 'sourceRevision', 'read', 'attemptedAt', 'lastSuccess', 'outcome', 'error', 'records']);
  if (!reviewed || !row || row.version !== 2 || row.sourceId !== reviewed.sourceId ||
      row.sourceRevision !== reviewed.sourceRevision || row.read !== reviewed.read) return null;
  const { attemptedAt, lastSuccess, outcome, error } = row;
  if ((attemptedAt !== null && !epoch(attemptedAt)) || (lastSuccess !== null && !epoch(lastSuccess)) ||
      (lastSuccess !== null && (attemptedAt === null || lastSuccess > attemptedAt))) return null;
  if (outcome === 'waiting') {
    if (attemptedAt !== null || lastSuccess !== null || error !== null) return null;
  } else if (outcome === 'available') {
    if (attemptedAt === null || lastSuccess !== attemptedAt || error !== null) return null;
  } else if (outcome === 'failed') {
    if (attemptedAt === null || (error !== 'temporarily-unavailable' && error !== 'access-unavailable' &&
        error !== 'bad-source-data')) return null;
  } else if (outcome === 'capacity') {
    if (attemptedAt === null || error !== 'resource-limit') return null;
  } else return null;
  const records = sourceRecords(row.records, reviewed);
  if (!records || (lastSuccess === null && records.length)) return null;
  return { version: 2, sourceId: reviewed.sourceId, sourceRevision: reviewed.sourceRevision, read: reviewed.read,
    attemptedAt, lastSuccess, outcome, error, records };
}

/** Report freshness by the last successful snapshot, never a later failed attempt. */
export function connectorReadFreshness(receipt: Pick<ConnectorReadReceipt, 'lastSuccess'>, now: number,
  maxAgeMs: number): 'unknown' | 'fresh' | 'stale' {
  const at = receipt.lastSuccess;
  if (!epoch(at) || !epoch(now) || now < at || !Number.isInteger(maxAgeMs) ||
      maxAgeMs < 1 || maxAgeMs > MAX_RANGE_DAYS * DAY_MS) return 'unknown';
  return now - at < maxAgeMs ? 'fresh' : 'stale';
}

/** Read already-supplied iCalendar bytes, not a URL or a grant to fetch. */
export async function observeAllDayCalendarBytes(scopeInput: unknown, bytes: Uint8Array,
  attemptedAt: number): Promise<ConnectorReadReceipt | null> {
  const scope = parseConnectorReadScope(scopeInput);
  // Provider URLs are not reviewed references. No URL from this adapter can
  // be opened, and it does not infer a date for floating or timed items.
  if (!scope || scope.referenceOrigin !== null || !epoch(attemptedAt)) return null;
  const report = (
    outcome: 'available' | 'capacity' | 'failed',
    error: ConnectorReadError | null,
    records: readonly ConnectorReadRecord[] = [],
  ) => parseConnectorReadReceipt({
    version: 2, sourceId: scope.sourceId, sourceRevision: scope.sourceRevision, read: scope.read,
    attemptedAt, lastSuccess: outcome === 'available' ? attemptedAt : null, outcome, error, records,
  }, scope);
  let snapshot: ReturnType<typeof parseCalendarSnapshot>;
  try { snapshot = parseCalendarSnapshot(bytes, 'pilot'); }
  catch (error) {
    return error instanceof CalendarBudgetError ? report('capacity', 'resource-limit') : report('failed', 'bad-source-data');
  }
  // Never turn a partial parse into an empty/new baseline or a deletion. The
  // caller can retain its last complete receipt without copying it into errors.
  const expected = scope.read === 'calendar-events' ? 'event' : 'deadline';
  const items = snapshot.items.filter(item => item.kind === expected);
  if (snapshot.skipped || items.some(item => item.when.kind !== 'date')) return report('failed', 'bad-source-data');

  const records: ConnectorReadRecord[] = [];
  const encoder = new TextEncoder();
  for (const item of items) {
    const date = item.when.value;
    if (date < scope.startDay || date > scope.endDay) continue;
    // UIDs may contain provider identifiers or addresses. Keep a stable
    // per-source/per-revision comparison ID without returning the raw UID.
    const material = JSON.stringify(['symind-all-day-ical-v1', scope.sourceId, scope.sourceRevision, scope.read, item.uid]);
    let digest: ArrayBuffer;
    try { digest = await crypto.subtle.digest('SHA-256', encoder.encode(material)); }
    catch { return report('failed', 'temporarily-unavailable'); }
    const itemId = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    records.push({ title: item.title, day: date, source: { sourceId: scope.sourceId, itemId, link: null } });
  }
  return report('available', null, records) ?? report('failed', 'bad-source-data');
}
