import { createArchiveActions } from './archive-actions.mjs';
import { backupCheck, isArchiveCommand } from './archive-files.mjs';
import { createArchivePickers } from './archive-pickers.mjs';
import { parseNotesRequest } from './local-notes.mjs';
import { runArchiveInWorker, runNotesInWorker } from './archive-storage.mjs';

export const ARCHIVE_PANEL_URL = 'symind://desktop/archive.html';

// Install one controller for each trusted panel document. The shell supplies
// sender metadata from native IPC, not the request body. Use host-owned window
// and navigation tokens, replacing the document token or disposing the
// controller on navigation, reload, or window close. Do not bind this handler
// or expose the preload bridge to ordinary browser tabs or HTTP routes.
export function createArchiveHost({
  archivePath,
  windowToken,
  documentToken,
  readLivePanel,
  dialogs,
  runOnStorage = runArchiveInWorker,
  notesEnabled = false,
  runOnNotes = runNotesInWorker,
}) {
  if (windowToken == null || documentToken == null || typeof readLivePanel !== 'function') {
    throw new Error('The archive host needs a trusted window and document binding.');
  }

  let disposed = false;
  let notesBusy = false;
  const matches = metadata => metadata?.windowToken === windowToken &&
    metadata.documentToken === documentToken &&
    metadata.isMainFrame === true &&
    metadata.url === ARCHIVE_PANEL_URL;

  const live = () => {
    if (disposed) return false;
    try { return matches(readLivePanel()); }
    catch { return false; }
  };

  const requireLivePanel = () => {
    if (!live()) throw new Error('The archive panel is no longer active.');
  };

  const guardDialog = select => async command => {
    requireLivePanel();
    const result = await select(command);
    requireLivePanel();
    return result;
  };

  const pickers = createArchivePickers(dialogs);
  const action = createArchiveActions({
    archivePath,
    chooseSource: guardDialog(pickers.chooseSource),
    chooseDestination: guardDialog(pickers.chooseDestination),
    async runOnStorage(command, input, output) {
      requireLivePanel();
      const result = await runOnStorage(command, input, output);
      requireLivePanel();
      return result;
    },
  });

  return Object.freeze({
    async dispatch(sender, ...args) {
      if (!matches(sender) || !live()) return { status: 'denied' };
      if (args.length !== 1 || !isArchiveCommand(args[0])) return { status: 'unsupported' };
      if (!notesEnabled && args[0] === backupCheck) return { status: 'unsupported' };
      const result = await action(args[0]);
      return live() ? result : { status: 'denied' };
    },

    async dispatchNotes(sender, ...args) {
      if (!notesEnabled || !matches(sender) || !live()) return { status: 'denied' };
      const request = args.length === 1 ? parseNotesRequest(args[0]) : null;
      if (!request) return { status: 'invalid' };
      if (notesBusy) return { status: 'busy' };
      notesBusy = true;
      try {
        const result = await runOnNotes(archivePath, request);
        return live() ? result : { status: 'denied' };
      } catch {
        return live() ? { status: 'failed' } : { status: 'denied' };
      } finally {
        notesBusy = false;
      }
    },

    dispose() { disposed = true; },
  });
}
