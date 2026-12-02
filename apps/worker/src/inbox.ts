import type { InboxEntry, InboxPage } from '../../../packages/shared/src/contracts.ts';
import type { SessionDb } from './auth.ts';
import { canvasOrigin } from './canvas-config.ts';
import type { CanvasEnv } from './canvas-config.ts';
import { canvasSource } from './canvas-snapshot.ts';

const pageSize = 30;
type InboxRow = { id: string; title: string; source_url: string | null; created_at: number; read_at: number | null };
const itemId = /^[A-Za-z0-9:_-]{1,128}$/;

export async function inboxPage(db: SessionDb, env: CanvasEnv, query: URLSearchParams): Promise<InboxPage | 'invalid'> {
  const ids = query.getAll('before');
  if (ids.length > 1) return 'invalid';
  const before = ids[0];
  const prefix = 'SELECT id, title, source_url, created_at, read_at FROM inbox_items';
  const order = 'ORDER BY created_at DESC, id LIMIT ?';
  let rows: InboxRow[];
  if (before !== undefined) {
    if (!itemId.test(before)) return 'invalid';
    const cursor = await db.prepare('SELECT created_at FROM inbox_items WHERE id = ?')
      .bind(before).first<{ created_at: number }>();
    if (!cursor) return 'invalid';
    ({ results: rows } = await db.prepare(`${prefix} WHERE created_at <= ?
      AND (created_at < ? OR id > ?) ${order}`)
      .bind(cursor.created_at, cursor.created_at, before, pageSize + 1).all<InboxRow>());
  } else {
    ({ results: rows } = await db.prepare(`${prefix} ${order}`).bind(pageSize + 1).all<InboxRow>());
  }

  const origin = canvasOrigin(env.CANVAS_ORIGIN);
  const entries: InboxEntry[] = rows.slice(0, pageSize).map(row => ({
    id: row.id, title: row.title, createdAt: row.created_at, readAt: row.read_at,
    sourceUrl: origin ? (canvasSource(row.source_url, origin)?.href ?? null) : null,
  }));
  return { entries, nextBefore: rows.length > pageSize ? (entries.at(-1)?.id ?? null) : null };
}

export async function inboxReadState(db: SessionDb, input: unknown, now: number) {
  if (!input || typeof input !== 'object' || !('id' in input) || typeof input.id !== 'string' ||
    !itemId.test(input.id) || !('read' in input) || typeof input.read !== 'boolean') return 'invalid';
  return db.prepare(`UPDATE inbox_items SET read_at = CASE WHEN ? = 1 THEN COALESCE(read_at, ?) ELSE NULL END
    WHERE id = ? RETURNING id, read_at AS readAt`)
    .bind(input.read ? 1 : 0, now, input.id).first<{ id: string; readAt: number | null }>();
}
