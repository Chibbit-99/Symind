import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { desktopArchivePath } from '../apps/desktop/src/archive-path.mjs';
import { MAX_NOTES_EXPORT_BYTES, openStudyStore } from '../apps/desktop/src/study-store.mjs';

const usage = `Symind local archive tools (Node.js 24)
  node scripts/study-archive.mjs path
  node scripts/study-archive.mjs backup <archive.sqlite> <new-folder>
  node scripts/study-archive.mjs export <archive.sqlite> <new-notes.json>
  node scripts/study-archive.mjs restore-sqlite <backup.sqlite> <new-archive.sqlite>
  node scripts/study-archive.mjs restore-json <notes.json> <new-archive.sqlite>

Use absolute paths in private local folders. Outputs must not already exist.
Archive files and exports are not encrypted. Nothing is uploaded.`;

function existingFile(path) {
  if (!lstatSync(path).isFile()) throw new Error('Choose an existing regular local file, not a link or device.');
  return path;
}

function readExport(path) {
  const fd = openSync(existingFile(path), 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_NOTES_EXPORT_BYTES) throw new Error('Choose a notes export no larger than 16 MiB.');
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length !== info.size) throw new Error('The export changed while it was being read.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally { closeSync(fd); }
}

function removeFailedOutput(path, error) {
  try { unlinkSync(path); } catch { /* If removal fails the original error still matters. */ }
  throw error;
}

function writeNewExport(path, text) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
  } catch (error) { removeFailedOutput(path, error); }
}

function restoreNew(command, source, target) {
  existingFile(source);
  const text = command === 'restore-json' ? readExport(source) : null;
  const fd = openSync(target, 'wx', 0o600); // Reserve a new target without replacing any file.
  try {
    closeSync(fd);
    const db = openStudyStore(target);
    try {
      return text === null ? db.restoreBackupIntoEmptyArchive(source) : db.restoreNotesIntoEmptyArchive(text);
    } finally { db.close(); }
  } catch (error) { removeFailedOutput(target, error); }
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
  if (!['backup', 'export', 'restore-sqlite', 'restore-json'].includes(command) ||
      args.length !== 3 || !isAbsolute(input) || !isAbsolute(output)) {
    throw new Error('Expected a command and two absolute paths. Run with --help for examples.');
  }
  if (command === 'backup' || command === 'export') {
    const source = openStudyStore(existingFile(input), { readOnly: true });
    try {
      if (command === 'backup') console.log(`Backup verified: ${source.backupToNewFolder(output)}`);
      else {
        writeNewExport(output, source.exportNotes());
        console.log(`Portable notes written: ${output}`);
      }
    } finally { source.close(); }
  } else {
    const count = restoreNew(command, input, output);
    console.log(`Restored ${count} note(s) into a new archive: ${output}`);
  }
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(`Symind archive: ${error instanceof Error ? error.message : 'Operation failed.'}`);
  process.exitCode = 1;
}
