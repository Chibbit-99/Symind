import { isArchiveCommand } from './archive-files.mjs';

// Wire these callbacks in the trusted desktop host. File paths come only
// from native selectors and the main process's configured archive, never
// from a command payload sent by a renderer. runOnStorage should execute
// archiveFileOperation away from the UI event loop.
export function createArchiveActions({ archivePath, chooseSource, chooseDestination, runOnStorage }) {
  let busy = false;
  return async command => {
    if (!isArchiveCommand(command)) return { status: 'unsupported' };
    if (busy) return { status: 'busy' };
    busy = true;
    try {
      const recovery = command === 'restore-sqlite' || command === 'restore-json';
      const source = recovery ? await chooseSource(command) : archivePath;
      if (!source) return { status: 'cancelled' };
      const destination = await chooseDestination(command);
      if (!destination) return { status: 'cancelled' };
      const result = await runOnStorage(command, source, destination);
      return recovery ? { status: 'complete', count: result.count } : { status: 'complete' };
    } catch (error) {
      // Do not send paths, note values, or raw SQLite/filesystem errors to the UI.
      return { status: error?.code === 'EEXIST' ? 'destination_exists' : 'failed' };
    } finally {
      busy = false;
    }
  };
}
