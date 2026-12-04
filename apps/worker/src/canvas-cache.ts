import type { ConnectorReadObservation } from '../../../packages/shared/src/contracts.ts';
import type { SessionDb } from './auth.ts';
import { CANVAS_CONNECTION_ID } from './canvas-config.ts';
import type { CanvasRecord, Snapshot } from './canvas-snapshot.ts';

const day = 86_400_000;
const maxRecords = 64;
const maxBytes = 96 * 1024;
type Diagnostic = Extract<Snapshot, { ok: false }>['reason'];
type Stored = {
  attempted_at: number;
  succeeded_at: number | null;
  diagnostic: Diagnostic | null;
  records_json: string;
};

export function prioritizeCanvasRecords(source: CanvasRecord[], now: number, timeZone: string,
  nearTermOnly = false): CanvasRecord[] {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  const days = new Map<number, string>();
  const civilDay = (ms: number): string => {
    const cached = days.get(ms);
    if (cached) return cached;
    const parts = fmt.formatToParts(ms);
    const value = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value ?? '').join('-');
    days.set(ms, value);
    return value;
  };
  const today = civilDay(now);
  const midnight = Date.parse(`${today}T00:00:00Z`);
  const from = new Date(midnight - 30 * day).toISOString().slice(0, 10);
  const to = new Date(midnight + 45 * day).toISOString().slice(0, 10);
  return source.flatMap(item => {
    if (item.when.kind === 'floating') return [];
    const instant = item.when.kind === 'instant' ? Date.parse(item.when.value) : null;
    // One day on each side covers all supported UTC offsets before translating to civil time.
    if (nearTermOnly && instant !== null && (instant < midnight - 31 * day || instant >= midnight + 47 * day)) return [];
    const localDay = instant === null ? item.when.value : civilDay(instant);
    if (nearTermOnly && (localDay < from || localDay > to)) return [];
    const past = instant === null ? localDay < today : instant < now;
    return [{ item, localDay, rank: item.kind !== 'deadline' ? 2 : past ? 1 : 0 }];
  }).sort((a, b) => a.rank - b.rank || (a.rank === 1 ? -1 : 1) *
    (a.localDay.localeCompare(b.localDay) || a.item.when.value.localeCompare(b.item.when.value)) ||
    a.item.uid.localeCompare(b.item.uid)).map(entry => entry.item);
}

export function projectCanvasRecords(source: CanvasRecord[], now: number, timeZone: string) {
  return prioritizeCanvasRecords(source, now, timeZone, true).slice(0, maxRecords);
}

type CanvasObservationRow = {
  attempted_at: number | null;
  succeeded_at: number | null;
  diagnostic: string | null;
  records_json: string | null;
};

export function projectCanvasObservation(row: CanvasObservationRow, now: number, timeZone: string):
  ConnectorReadObservation<typeof CANVAS_CONNECTION_ID, CanvasRecord> {
  const lastSuccess = row.succeeded_at;
  const outcome = row.diagnostic === 'too_large' ? 'capacity' : row.diagnostic ? 'failed' :
    lastSuccess === null ? 'waiting' : 'available';
  return {
    sourceId: CANVAS_CONNECTION_ID,
    attemptedAt: row.attempted_at,
    lastSuccess,
    outcome,
    records: projectCanvasRecords(JSON.parse(row.records_json ?? '[]') as CanvasRecord[], now, timeZone),
  };
}

export function canvasCachePayload(input: CanvasRecord[], observedAt: number, timeZone: string) {
  const records = projectCanvasRecords(input, observedAt, timeZone);
  // Bounded by bytes independently of row count, including JSON escaping and multibyte titles.
  const encoder = new TextEncoder();
  let cost = 2;
  const fitting: string[] = [];
  for (const record of records) {
    const row = JSON.stringify(record);
    const bytes = encoder.encode(row).length + Number(Boolean(fitting.length));
    if (cost + bytes > maxBytes) break;
    fitting.push(row);
    cost += bytes;
  }
  return `[${fitting.join(',')}]`;
}

export async function saveCanvasObservation(db: SessionDb, configRevision: number, attemptedAt: number,
  timeZone: string, snapshot: Snapshot): Promise<boolean> {
  if (!Number.isSafeInteger(configRevision) || configRevision < 1 ||
      !Number.isSafeInteger(attemptedAt) || attemptedAt <= 0 || attemptedAt > 253_398_000_000_000) return false;
  const payload = snapshot.ok ? canvasCachePayload(snapshot.records, attemptedAt, timeZone) : '[]';
  const result = await db.prepare(`
    INSERT INTO canvas_working_cache (
      connection_id, config_revision, attempted_at, succeeded_at, diagnostic, records_json
    )
      SELECT id, config_revision, ?, NULLIF(?, -1), NULLIF(?, ''), ?
      FROM connections WHERE id = ? AND kind = 'ical' AND enabled = 1
        AND encrypted_config IS NOT NULL AND config_revision = ?
    ON CONFLICT(connection_id) DO UPDATE SET
      config_revision = excluded.config_revision, attempted_at = excluded.attempted_at,
      succeeded_at = COALESCE(excluded.succeeded_at, canvas_working_cache.succeeded_at),
      diagnostic = excluded.diagnostic,
      records_json = CASE WHEN excluded.succeeded_at IS NULL THEN canvas_working_cache.records_json
        ELSE excluded.records_json END
    WHERE excluded.config_revision = canvas_working_cache.config_revision
      AND excluded.attempted_at > canvas_working_cache.attempted_at
    RETURNING attempted_at
  `).bind(attemptedAt, snapshot.ok ? attemptedAt : -1, snapshot.ok ? '' : snapshot.reason,
    payload, CANVAS_CONNECTION_ID, configRevision).first<{ attempted_at: number }>();
  return result !== null;
}

export async function readCanvasWorkingSet(db: SessionDb, now: number, timeZone: string) {
  const result = await db.prepare(`
    SELECT cache.attempted_at, cache.succeeded_at, cache.diagnostic, cache.records_json
      FROM canvas_working_cache AS cache JOIN connections AS conn ON conn.id = cache.connection_id
      WHERE conn.id = ? AND conn.enabled = 1 AND conn.config_revision = cache.config_revision
  `).bind(CANVAS_CONNECTION_ID).first<Stored>();
  if (!result) return null;
  const observation = projectCanvasObservation(result, now, timeZone);
  const { lastSuccess } = observation;
  return {
    attemptedAt: result.attempted_at,
    lastSuccess,
    diagnostic: result.diagnostic,
    stale: observation.outcome !== 'available' || lastSuccess === null || now - lastSuccess >= 36 * 3_600_000,
    records: observation.records,
  };
}
