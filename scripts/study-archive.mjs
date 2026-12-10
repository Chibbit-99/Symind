import { isAbsolute } from 'node:path';
import { desktopArchivePath } from '../apps/desktop/src/archive-path.mjs';
import { archiveFileOperation, isArchiveCommand, portablePreflight } from '../apps/desktop/src/archive-files.mjs';
import { verifyStudyBackup } from '../apps/desktop/src/study-store.mjs';

const usage = `Symind local archive tools (Node.js 24)
  node scripts/study-archive.mjs path
  node scripts/study-archive.mjs backup <archive.sqlite> <new-folder>
  node scripts/study-archive.mjs verify-backup <detached-backup.sqlite>
  node scripts/study-archive.mjs verify-json <notes.json>
  node scripts/study-archive.mjs export <archive.sqlite> <new-notes.json>
  node scripts/study-archive.mjs restore-sqlite <backup.sqlite> <new-archive.sqlite>
  node scripts/study-archive.mjs restore-json <notes.json> <new-archive.sqlite>

Use absolute paths in private local folders. Outputs must not already exist.
Archive files and exports are not encrypted. Nothing is uploaded.`;

function main(args) {
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    console.log(usage);
    return;
  }
  if (args.length === 1 && args[0] === 'path') {
    console.log(desktopArchivePath());
    return;
  }
  const [command, input, output] = args;
  if (command === 'verify-backup') {
    if (args.length !== 2) throw new Error('Provide exactly one absolute detached backup path.');
    const count = verifyStudyBackup(input);
    console.log(`SQLite backup verified: ${count} recoverable note(s). No restore was performed.`);
    return;
  }
  if (command === 'verify-json') {
    try {
      if (args.length !== 2 || !isAbsolute(input) ||
        (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(input) || input.slice(2).includes(':')))) {
        throw new Error();
      }
      // Use the same bounded read and validation as desktop restore preflight.
      // The internal digest is only for binding a later restore, not CLI output.
      archiveFileOperation(portablePreflight, input);
    } catch {
      throw new Error('Could not verify a portable Symind notes export.');
    }
    console.log('Portable Symind notes export verified. No restore was performed.');
    return;
  }
  if (args.length !== 3 || !isArchiveCommand(command)) {
    throw new Error('Expected a command and two absolute paths. Run with --help for examples.');
  }
  const result = archiveFileOperation(command, input, output);
  if (command === 'backup') console.log(`Backup verified: ${result.path}`);
  else if (command === 'export') console.log(`Portable notes written: ${result.path}`);
  else console.log(`Restored ${result.count} note(s) into a new archive: ${result.path}`);
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(`Symind archive: ${error instanceof Error ? error.message : 'Operation failed.'}`);
  process.exitCode = 1;
}
