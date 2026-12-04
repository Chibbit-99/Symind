import { backupCheck, isArchiveCommand, isPortableDigest, portablePreflight } from './archive-files.mjs';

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
      const checking = command === backupCheck;
      const source = recovery || checking ? await chooseSource(command) : archivePath;
      if (!source) return { status: 'cancelled' };
      if (checking) {
        const result = await runOnStorage(command, { selected: source, archivePath });
        if (!Number.isSafeInteger(result?.count) || result.count < 0) return { status: 'failed' };
        return { status: 'complete', count: result.count };
      }
      let digest;
      if (command === 'restore-json') {
        const reviewed = await runOnStorage(portablePreflight, source);
        if (!isPortableDigest(reviewed?.digest)) return { status: 'failed' };
        digest = reviewed.digest;
      }
      const destination = await chooseDestination(command);
      if (!destination) return { status: 'cancelled' };
      const output = digest === undefined ? destination : { target: destination, digest };
      const result = await runOnStorage(command, source, output);
      return recovery ? { status: 'complete', count: result.count } : { status: 'complete' };
    } catch (error) {
      // Do not send paths, note values, or raw SQLite/filesystem errors to the UI.
      const status = error?.code === 'EEXIST' ? 'destination_exists' :
        error?.code === 'INVALID_PORTABLE_EXPORT' ? 'invalid_export' :
          error?.code === 'PORTABLE_SOURCE_CHANGED' ? 'source_changed' : 'failed';
      return { status };
    } finally {
      busy = false;
    }
  };
}
