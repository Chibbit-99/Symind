import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const jsonExtensions = ['json'];
const sqliteExtensions = ['sqlite', 'sqlite3', 'db'];

function chosenPath(path) {
  if (path == null) return null;
  if (typeof path !== 'string' || path.includes('\0') || !isAbsolute(path)) {
    throw new Error('The desktop picker must return an absolute path or cancel.');
  }
  return path;
}

// Wire these selectors in the desktop host, not in the renderer. The native
// dialog adapters resolve to one absolute path or null, without writing files.
// Options describe the choice; an OS may not display every hint or filter.
export function createArchivePickers({ selectFolder, openFile, saveFile, now = () => new Date() }) {
  return {
    async chooseSource(command) {
      if (command === 'restore-json') {
        return chosenPath(await openFile({
          title: 'Open a Symind notes export',
          extensions: [...jsonExtensions],
        }));
      }
      if (command === 'verify-backup') {
        return chosenPath(await openFile({
          title: 'Check a closed, detached Symind SQLite backup',
          extensions: [...sqliteExtensions],
        }));
      }
      if (command === 'restore-sqlite') {
        return chosenPath(await openFile({
          title: 'Open a Symind archive backup',
          extensions: [...sqliteExtensions],
        }));
      }
      throw new Error('Only archive recovery opens a source file.');
    },

    async chooseDestination(command) {
      if (command === 'backup') {
        const parent = chosenPath(await selectFolder({
          title: 'Choose a private local folder for an unencrypted Symind backup',
          detail: 'A new dated Symind backup folder will be created inside this folder.',
        }));
        if (parent === null) return null;
        if (!(await stat(parent)).isDirectory()) throw new Error('Choose an existing folder for the backup.');
        const date = now().toISOString().replace(/:/g, '-').replace(/\.\d{3}Z$/, 'Z');
        // The storage operation reserves this new directory exclusively.
        // Creating it here would make the actual backup fail with EEXIST.
        return join(parent, `Symind-backup-${date}-${randomUUID()}`);
      }
      if (command === 'export') {
        return chosenPath(await saveFile({
          title: 'Save an unencrypted Symind notes export',
          detail: 'Choose a private local location. Existing files will not be replaced.',
          extensions: [...jsonExtensions],
          suggestedName: 'symind-notes.json',
        }));
      }
      if (command === 'restore-json' || command === 'restore-sqlite') {
        return chosenPath(await saveFile({
          title: 'Save the recovered notes to a new Symind archive',
          detail: 'Choose a new file. The current archive and selected backup will not be replaced.',
          extensions: [...sqliteExtensions],
          suggestedName: 'symind-recovered.sqlite',
        }));
      }
      throw new Error('Unsupported archive destination.');
    },
  };
}
