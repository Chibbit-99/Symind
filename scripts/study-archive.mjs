import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { desktopArchivePath } from '../apps/desktop/src/archive-path.mjs';
import { archiveFileOperation, isArchiveCommand, portablePreflight, readExport } from '../apps/desktop/src/archive-files.mjs';
import { readNotesExport, verifyStudyBackup } from '../apps/desktop/src/study-store.mjs';

const usage = `Symind local archive tools (Node.js 24)
  node scripts/study-archive.mjs path
  node scripts/study-archive.mjs backup <archive.sqlite> <new-folder>
  node scripts/study-archive.mjs verify-backup <detached-backup.sqlite>
  node scripts/study-archive.mjs verify-json <notes.json>
  node scripts/study-archive.mjs compare-json <older-notes.json> <newer-notes.json>
  node scripts/study-archive.mjs verify-recovery-json <original-notes.json> <recovered-notes.json>
  node scripts/study-archive.mjs verify-recovery-sqlite <original-backup.sqlite> <recovered-backup.sqlite>
  node scripts/study-archive.mjs export <archive.sqlite> <new-notes.json>
  node scripts/study-archive.mjs restore-sqlite <backup.sqlite> <new-archive.sqlite>
  node scripts/study-archive.mjs restore-json <notes.json> <new-archive.sqlite>

Use absolute paths in private local folders. Outputs must not already exist.
Archive files and exports are not encrypted. Nothing is uploaded.`;

function localPortablePath(path) {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0') &&
    (process.platform !== 'win32' || (/^[A-Za-z]:[\\/]/.test(path) && !path.slice(2).includes(':')));
}

function comparePortableNotes(older, newer) {
  const previous = new Map(readNotesExport(readExport(older).text).map(note => [note.id.toLowerCase(), note]));
  let added = 0;
  let changed = 0;
  let unchanged = 0;
  for (const note of readNotesExport(readExport(newer).text)) {
    const identity = note.id.toLowerCase();
    const before = previous.get(identity);
    if (!before) {
      added++;
      continue;
    }
    previous.delete(identity);
    if (before.id === note.id && before.title === note.title && before.body === note.body &&
        before.createdAt === note.createdAt && before.updatedAt === note.updatedAt && before.revision === note.revision) {
      unchanged++;
    } else changed++;
  }
  return { added, removed: previous.size, changed, unchanged };
}

function backupFingerprint(path, identity) {
  // Store only a fixed-size hash per validated note, not its text. Sorting
  // by exact ID makes this independent of SQLite row order and layout.
  const records = new Map();
  const count = verifyStudyBackup(path, identity, note => {
    records.set(note.id, createHash('sha256').update(JSON.stringify(note)).digest());
  });
  const hash = createHash('sha256');
  for (const id of [...records.keys()].sort()) hash.update(records.get(id));
  return { count, digest: hash.digest('hex') };
}

function compareRecoveredStudyBackups(original, recovered) {
  const a = lstatSync(original, { bigint: true });
  const b = lstatSync(recovered, { bigint: true });
  if (a.dev === b.dev && a.ino === b.ino) throw new Error('Choose two separate backup files.');
  // Bind each checked file to its observed identity. The shared verifier
  // rejects nonordinary files, invalid identities and changing inputs.
  const left = backupFingerprint(original, a);
  const right = backupFingerprint(recovered, b);
  return left.count === right.count && left.digest === right.digest ? left.count : null;
}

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
  if (command === 'verify-recovery-sqlite') {
    let count;
    try {
      if (args.length !== 3 || !localPortablePath(input) || !localPortablePath(output)) throw new Error();
      count = compareRecoveredStudyBackups(input, output);
    } catch {
      throw new Error('Could not compare two separate detached Symind SQLite backups.');
    }
    if (count === null) {
      console.error('Symind archive: Recovered SQLite note records differ.');
      process.exitCode = 2;
    } else {
      console.log(`Recovered SQLite note records match. Verified ${count} note(s). No files changed.`);
    }
    return;
  }
  if (command === 'verify-json') {
    try {
      if (args.length !== 2 || !localPortablePath(input)) throw new Error();
      // Use the same bounded read and validation as desktop restore preflight.
      // The internal digest is only for binding a later restore, not CLI output.
      archiveFileOperation(portablePreflight, input);
    } catch {
      throw new Error('Could not verify a portable Symind notes export.');
    }
    console.log('Portable Symind notes export verified. No restore was performed.');
    return;
  }
  if (command === 'compare-json' || command === 'verify-recovery-json') {
    const checkingRecovery = command === 'verify-recovery-json';
    let counts;
    try {
      if (args.length !== 3 || !localPortablePath(input) || !localPortablePath(output)) throw new Error();
      counts = comparePortableNotes(input, output);
    } catch {
      throw new Error(checkingRecovery ? 'Could not verify portable Symind recovery exports.' :
        'Could not compare portable Symind notes exports.');
    }
    if (checkingRecovery) {
      if (counts.added || counts.removed || counts.changed) {
        console.error('Symind archive: Recovered note records differ. Use compare-json for counts.');
        process.exitCode = 2;
      } else {
        console.log(`Recovered note records match. Verified ${counts.unchanged} note(s). No files changed.`);
      }
      return;
    }
    console.log(`Portable notes compared. Added: ${counts.added}; removed: ${counts.removed}; changed: ${counts.changed}; unchanged: ${counts.unchanged}. No files changed.`);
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
