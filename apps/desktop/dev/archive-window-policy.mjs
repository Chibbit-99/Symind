import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';
import { ARCHIVE_PANEL_URL } from '../src/archive-host.mjs';

export const ARCHIVE_ELECTRON_VERSION = '44.12.0';
export const ARCHIVE_ORIGIN = 'symind://desktop';
export const ARCHIVE_CHANNEL = 'symind:archive:run';
export const NOTES_CHANNEL = 'symind:notes:run';

const assets = new Map([
  [ARCHIVE_PANEL_URL, ['archive.html', 'text/html; charset=utf-8']],
  [`${ARCHIVE_ORIGIN}/archive.css`, ['archive.css', 'text/css; charset=utf-8']],
  [`${ARCHIVE_ORIGIN}/notes.js`, ['notes.js', 'text/javascript; charset=utf-8']],
  [`${ARCHIVE_ORIGIN}/archive.js`, ['archive.js', 'text/javascript; charset=utf-8']],
]);

const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), usb=()',
  'X-Content-Type-Options': 'nosniff',
};

export function isArchiveRequest(url, method) {
  return method === 'GET' && assets.has(url);
}

export async function archiveAssetResponse(request) {
  if (!isArchiveRequest(request.url, request.method)) {
    return new Response(null, { status: 404, headers: securityHeaders });
  }
  const [name, mime] = assets.get(request.url);
  const bytes = await readFile(new URL(`../renderer/${name}`, import.meta.url));
  return new Response(bytes, { headers: { ...securityHeaders, 'Content-Type': mime } });
}

export function trustedArchiveFrame(contents, sender, frame) {
  try {
    if (sender !== contents || contents.isDestroyed() ||
        !frame || frame.detached || frame.parent !== null ||
        frame.url !== ARCHIVE_PANEL_URL || frame.origin !== ARCHIVE_ORIGIN) return null;
    const { frameTreeNodeId, processId, routingId } = frame;
    const main = contents.mainFrame;
    if (!main || main.detached ||
        ![frameTreeNodeId, processId, routingId].every(Number.isInteger) ||
        main.frameTreeNodeId !== frameTreeNodeId || main.processId !== processId ||
        main.routingId !== routingId) return null;
    return `${frameTreeNodeId}:${processId}:${routingId}`;
  } catch {
    return null;
  }
}

// For operator-only synthetic acceptance: keep the native dialog, but never
// hand its result to storage unless it resolves to this one fixture name in
// the canonical fixture directory. Cancellation still comes from the OS.
export async function disposableExportSelection(expected, picked) {
  if (picked === null) return null;
  if (typeof picked !== 'string' || typeof expected !== 'string' || !isAbsolute(picked) || !isAbsolute(expected) ||
      picked.includes('\0') || expected.includes('\0') || relative(expected, picked) !== '' ||
      await realpath(dirname(expected)) !== dirname(expected)) {
    throw new Error('The manual preview can only write its one disposable export.');
  }
  return expected;
}
