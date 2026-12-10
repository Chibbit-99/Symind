// Development-only Electron spike. Not a runtime or packaging choice for the
// companion or the separately installed Playwright mini-browser.
import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, protocol, session } from 'electron';
import { ARCHIVE_PANEL_URL, createArchiveHost } from '../src/archive-host.mjs';
import {
  ARCHIVE_CHANNEL, NOTES_CHANNEL, ARCHIVE_ELECTRON_VERSION, archiveAssetResponse, disposableExportSelection, isArchiveRequest, trustedArchiveFrame,
} from './archive-window-policy.mjs';

if (process.versions.electron !== ARCHIVE_ELECTRON_VERSION) {
  throw new Error(`The development archive window requires Electron ${ARCHIVE_ELECTRON_VERSION}.`);
}
app.enableSandbox();
app.commandLine.appendSwitch('disable-background-networking');
protocol.registerSchemesAsPrivileged([{ scheme: 'symind', privileges: { standard: true, secure: true } }]);

export const archivePreload = fileURLToPath(new URL('./archive-preload.cjs', import.meta.url));

function windowDialogs(window, archivePath, disposableExport, disposableBackup, disposableRecovery) {
  const directory = dirname(archivePath);
  const recoveryExtension = disposableRecovery ? extname(disposableRecovery.source).slice(1) : null;
  if (recoveryExtension !== null && !['json', 'sqlite'].includes(recoveryExtension)) {
    throw new Error('The disposable recovery source must be JSON or SQLite.');
  }
  const filters = extensions => [{ name: 'Symind files', extensions }];
  const pickOne = result => !result.canceled && result.filePaths.length === 1 ? result.filePaths[0] : null;

  return {
    async selectFolder({ title, detail }) {
      if (disposableExport || disposableRecovery) return null;
      const picked = pickOne(await dialog.showOpenDialog(window, {
        title, message: detail, defaultPath: directory, properties: ['openDirectory', 'dontAddToRecent'],
      }));
      if (!disposableBackup) return picked;
      const target = await disposableExportSelection(disposableBackup, picked);
      if (target && await realpath(target) !== target) throw new Error('The test backup folder is not canonical.');
      return target;
    },
    async openFile({ title, extensions }) {
      if (disposableExport || disposableBackup || (recoveryExtension !== null && !extensions.includes(recoveryExtension))) return null;
      const picked = pickOne(await dialog.showOpenDialog(window, {
        title, defaultPath: disposableRecovery ? dirname(disposableRecovery.source) : directory,
        filters: filters(extensions), properties: ['openFile', 'dontAddToRecent'],
      }));
      if (!disposableRecovery) return picked;
      const source = await disposableExportSelection(disposableRecovery.source, picked);
      if (source && (!(await lstat(source)).isFile() || await realpath(source) !== source)) {
        throw new Error('The test recovery source is not a canonical regular file.');
      }
      return source;
    },
    async saveFile({ title, detail, suggestedName, extensions }) {
      if (disposableBackup || (disposableRecovery && !extensions.includes('sqlite'))) return null;
      const defaultFolder = disposableRecovery ? dirname(disposableRecovery.destination) : directory;
      const result = await dialog.showSaveDialog(window, {
        title, message: detail, defaultPath: disposableExport ?? join(defaultFolder, suggestedName),
        filters: filters(extensions), properties: ['dontAddToRecent'],
      });
      const picked = result.canceled ? null : result.filePath ?? null;
      const restricted = disposableExport ?? disposableRecovery?.destination;
      return restricted ? disposableExportSelection(restricted, picked) : picked;
    },
  };
}

export async function openArchiveWindow({
  archivePath, dialogs, disposableExport, disposableBackup, disposableRecovery, show = true, progress = () => {},
}) {
  const restrictions = [disposableExport, disposableBackup, disposableRecovery].filter(Boolean).length;
  if (restrictions > 1 || (restrictions && dialogs)) {
    throw new Error('A disposable chooser scope must use one real native dialog workflow.');
  }
  progress('waiting for Electron ready');
  await app.whenReady();
  progress('Electron is ready; applying archive session policy');
  const scope = session.fromPartition(`symind-archive-dev-${randomUUID()}`, { cache: false });
  scope.protocol.handle('symind', archiveAssetResponse);
  scope.webRequest.onBeforeRequest((request, callback) => {
    callback({ cancel: !isArchiveRequest(request.url, request.method) });
  });
  scope.setPermissionCheckHandler(() => false);
  scope.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  scope.setDevicePermissionHandler(() => false);
  scope.on('will-download', event => event.preventDefault());

  const window = new BrowserWindow({
    width: 900, height: 720, minWidth: 320, show: false,
    title: 'Symind archive development preview',
    webPreferences: {
      session: scope, preload: archivePreload, sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, webviewTag: false, devTools: false, spellcheck: false,
    },
  });
  window.removeMenu();
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(event, details => details.preventDefault());
  }

  let host;
  const active = new Set();
  const closed = Promise.withResolvers();
  const revoke = () => {
    host?.dispose();
    host = undefined;
  };
  // This spike supports one document per window. Any subsequent navigation,
  // including a same-document navigation, revokes it rather than rebinding.
  contents.on('did-start-navigation', revoke);
  contents.on('did-navigate-in-page', revoke);
  contents.on('render-process-gone', () => {
    progress('archive renderer process exited');
    revoke();
  });
  contents.on('preload-error', () => progress('archive preload failed'));
  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (isMainFrame && Number.isInteger(code)) progress(`archive main-frame load failed (${code})`);
  });

  const installedHandlers = [];
  let draining;
  const shutdown = () => {
    if (draining) return draining;
    revoke();
    for (const channel of installedHandlers) ipcMain.removeHandler(channel);
    // Start the drain from the trusted host, not from renderer or platform
    // window notifications. The native closed event uses the same path.
    draining = Promise.allSettled([...active]).then(() => { scope.protocol.unhandle('symind'); });
    void draining.then(closed.resolve, closed.reject);
    return draining;
  };
  window.once('closed', shutdown);
  const close = async () => {
    try { await shutdown(); }
    finally {
      if (!window.isDestroyed()) window.destroy();
    }
  };

  try {
    progress('loading bundled archive document');
    await window.loadURL(ARCHIVE_PANEL_URL);
    progress('validating bundled main frame');
    const expectedFrame = trustedArchiveFrame(contents, contents, contents.mainFrame);
    if (!expectedFrame) throw new Error('The trusted archive document did not load.');
    const windowToken = Object.freeze({});
    const documentToken = Object.freeze({});
    const identify = (sender, frame) => trustedArchiveFrame(contents, sender, frame) === expectedFrame
      ? { windowToken, documentToken, isMainFrame: true, url: ARCHIVE_PANEL_URL }
      : null;

    host = createArchiveHost({
      archivePath, windowToken, documentToken,
      readLivePanel: () => contents.isDestroyed() ? null : identify(contents, contents.mainFrame),
      dialogs: dialogs ?? windowDialogs(window, archivePath, disposableExport, disposableBackup, disposableRecovery),
      notesEnabled: restrictions === 0,
    });
    for (const [channel, method] of [[ARCHIVE_CHANNEL, 'dispatch'], [NOTES_CHANNEL, 'dispatchNotes']]) {
      ipcMain.handle(channel, async (event, ...args) => {
        if (!host) return { status: 'denied' };
        const operation = host[method](identify(event.sender, event.senderFrame), ...args);
        active.add(operation);
        try { return await operation; }
        finally { active.delete(operation); }
      });
      installedHandlers.push(channel);
    }
    if (show) window.show();
    progress('archive window loaded and IPC bound');
    return { window, close, closed: closed.promise };
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
}
