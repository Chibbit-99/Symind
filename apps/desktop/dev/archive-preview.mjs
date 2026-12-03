import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import { openStudyStore } from '../src/study-store.mjs';
import { openArchiveWindow } from './archive-window.mjs';

app.on('window-all-closed', () => {}); // Drain any already-dispatched archive operation.

async function startPreview() {
  const workspace = mkdtempSync(join(tmpdir(), 'symind-archive-preview-'));
  const archivePath = join(workspace, 'synthetic-study.sqlite');
  try {
    const chromiumProfile = join(workspace, 'profile');
    mkdirSync(chromiumProfile);
    app.setPath('userData', chromiumProfile);
    const local = openStudyStore(archivePath);
    try {
      local.create({ title: 'Synthetic study note', body: 'Fixture for the development archive preview.' });
    } finally { local.close(); }
    const { closed } = await openArchiveWindow({ archivePath });
    await closed;
  } finally {
    // Remove the trial database before the Chromium profile, which Windows
    // may keep locked until process exit. User-chosen exports are untouched.
    try { rmSync(archivePath, { force: true }); }
    catch { console.warn('The disposable trial database could not be removed.'); }
    try { rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
    catch { console.warn('The runtime still holds its disposable development profile open.'); }
  }
}

// Electron emits ready only after ESM entry evaluation has returned. Keep
// the synchronous profile setup but do not await the ready-dependent window
// lifecycle at module scope.
void startPreview().then(
  () => app.exit(0),
  () => {
    console.error('The local development archive window could not start.');
    app.exit(1);
  },
);
