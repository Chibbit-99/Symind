import type { SchedulerBinding } from './scheduler-gate.ts';
import type { OwnerEnv, SessionDb } from './auth.ts';

const utf8 = new TextEncoder();
export const CANVAS_CONNECTION_ID = 'canvas-pilot';
const context = utf8.encode('symind:canvas-pilot:feed:v1');

export interface CanvasEnv extends OwnerEnv, SchedulerBinding {
  CANVAS_ORIGIN?: string;
  CONNECTOR_ENCRYPTION_KEY?: string;
}

export function canvasOrigin(value: string | undefined): string | null {
  return value && !/\s/.test(value) && /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.instructure\.com$/.test(value) ? value : null;
}

export function canvasFeedUrl(value: unknown, origin: string): string | null {
  if (typeof value !== 'string' || value.length > 350 || /\s/.test(value) || !canvasOrigin(origin) ||
      !value.startsWith(`${origin}/feeds/calendars/`)) return null;
  const path = value.slice(origin.length);
  // Validate the literal path, not a normalized URL that could lose a query, port, or encoding.
  return /^\/feeds\/calendars\/[A-Za-z0-9_-]{12,240}\.ics$/.test(path) ? value : null;
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding');
  const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0));
  if (encode(bytes) !== value) throw new Error('Noncanonical encoding');
  return bytes;
}

async function config(env: CanvasEnv): Promise<{ origin: string; key: CryptoKey } | null> {
  const origin = canvasOrigin(env.CANVAS_ORIGIN);
  const encoded = env.CONNECTOR_ENCRYPTION_KEY;
  if (!origin || encoded?.length !== 43 || encoded === env.OWNER_ACCESS_TOKEN) return null;
  try {
    const bytes = decode(encoded);
    if (bytes.length !== 32) return null;
    return { origin, key: await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']) };
  } catch { return null; }
}

export async function sealCanvasUrl(url: string, env: CanvasEnv): Promise<string | null> {
  const settings = await config(env);
  if (!settings || !canvasFeedUrl(url, settings.origin)) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context }, settings.key, utf8.encode(url));
  return `v1.${encode(iv)}.${encode(new Uint8Array(sealed))}`;
}

// Internal only: the API returns status, never this value or its encrypted envelope.
export async function unsealCanvasUrl(sealed: string, env: CanvasEnv): Promise<string | null> {
  if (sealed.length > 550) return null;
  const [version, iv, ciphertext, ...extra] = sealed.split('.');
  if (version !== 'v1' || !iv || !ciphertext || extra.length) return null;
  const settings = await config(env);
  if (!settings) return null;
  try {
    const nonce = decode(iv);
    if (nonce.length !== 12) return null;
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: context },
      settings.key, decode(ciphertext));
    return canvasFeedUrl(new TextDecoder('utf-8', { fatal: true }).decode(bytes), settings.origin);
  } catch { return null; }
}

export async function canvasStatus(db: SessionDb, env: CanvasEnv) {
  const row = await db.prepare(
    "SELECT encrypted_config FROM connections WHERE id = ? AND kind = 'ical' AND enabled = 1",
  ).bind(CANVAS_CONNECTION_ID).first<{ encrypted_config: string | null }>();
  return {
    available: Boolean(await config(env)),
    saved: Boolean(row?.encrypted_config),
    ready: Boolean(row?.encrypted_config && await unsealCanvasUrl(row.encrypted_config, env)),
  };
}

export async function setCanvasConfig(db: SessionDb, env: CanvasEnv, input: unknown): Promise<'invalid' | 'setup' | 'saved' | 'removed'> {
  if (!input || typeof input !== 'object' || !('action' in input)) return 'invalid';
  if (input.action === 'remove') {
    await db.prepare(`UPDATE connections SET enabled = 0, encrypted_config = NULL, last_success_at = NULL,
      config_revision = config_revision + 1 WHERE id = ? AND kind = 'ical' AND enabled = 1`).bind(CANVAS_CONNECTION_ID).run();
    return 'removed';
  }
  if (input.action !== 'save' || !('url' in input)) return 'invalid';
  const settings = await config(env);
  if (!settings) return 'setup';
  const url = canvasFeedUrl(input.url, settings.origin);
  if (!url) return 'invalid';
  const sealed = await sealCanvasUrl(url, env);
  if (!sealed) return 'setup';
  await db.prepare(`INSERT INTO connections (id, kind, label, enabled, encrypted_config)
    VALUES (?, 'ical', 'Canvas calendar', 1, ?)
    ON CONFLICT(id) DO UPDATE SET enabled = 1, encrypted_config = excluded.encrypted_config,
      last_success_at = NULL, config_revision = connections.config_revision + 1`).bind(CANVAS_CONNECTION_ID, sealed).run();
  return 'saved';
}
