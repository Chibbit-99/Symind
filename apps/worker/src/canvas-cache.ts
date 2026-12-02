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

function project(source: CanvasRecord[], now: number): CanvasRecord[] {
  const from = new Date(now - 30 * day).toISOString().slice(0, 10);
  const to = new Date(now + 45 * day).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  // Prefer upcoming deadlines, then recent overdue deadlines, then ordinary events.
  const rank = (item: CanvasRecord) => item.kind !== 'deadline' ? 2 :
    item.when.value.slice(0, 10) < today ? 1 : 0;
  return source.filter(item => item.when.kind !== 'floating' &&
    item.when.value.slice(0, 10) >= from && item.when.value.slice(0, 10) <= to)
    .sort((a, b) => {
      const r = rank(a);
      return r - rank(b) || (r === 1 ? -1 : 1) * a.when.value.localeCompare(b.when.value) ||
        a.uid.localeCompare(b.uid);
    }).slice(0, maxRecords);
}

export async function saveCanvasObservation(db: SessionDb, configRevision: number, attemptedAt: number,
  snapshot: Snapshot): Promise<boolean> {
  if (!Number.isSafeInteger(configRevision) || configRevision < 1 ||
      !Number.isSafeInteger(attemptedAt) || attemptedAt <= 0 || attemptedAt > 253_398_000_000_000) return false;
  const records = snapshot.ok ? project(snapshot.records, attemptedAt) : [];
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
  const payload = `[${fitting.join(',')}]`;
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

export async function readCanvasWorkingSet(db: SessionDb, now: number) {
  const result = await db.prepare(`
    SELECT cache.attempted_at, cache.succeeded_at, cache.diagnostic, cache.records_json
      FROM canvas_working_cache AS cache JOIN connections AS conn ON conn.id = cache.connection_id
      WHERE conn.id = ? AND conn.enabled = 1 AND conn.config_revision = cache.config_revision
  `).bind(CANVAS_CONNECTION_ID).first<Stored>();
  if (!result) return null;
  const lastSuccess = result.succeeded_at;
  return {
    attemptedAt: result.attempted_at,
    lastSuccess,
    diagnostic: result.diagnostic,
    stale: lastSuccess === null || Boolean(result.diagnostic) || now - lastSuccess >= 36 * 3_600_000,
    records: project(JSON.parse(result.records_json) as CanvasRecord[], now),
  };
}
