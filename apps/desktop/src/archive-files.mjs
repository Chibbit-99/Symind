import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { MAX_NOTES_EXPORT_BYTES, openStudyStore } from './study-store.mjs';

const commands = new Set(['backup', 'export', 'restore-sqlite', 'restore-json']);

export function isArchiveCommand(command) {
  return commands.has(command);
}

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

// Runs only in a trusted local host, never in the web app or renderer.
export function archiveFileOperation(command, input, output) {
  if (!isArchiveCommand(command) || typeof input !== 'string' || typeof output !== 'string' ||
      !isAbsolute(input) || !isAbsolute(output)) {
    throw new Error('Expected a command and two absolute paths.');
  }
  if (command === 'backup' || command === 'export') {
    const source = openStudyStore(existingFile(input), { readOnly: true });
    try {
      if (command === 'backup') return { path: source.backupToNewFolder(output) };
      writeNewExport(output, source.exportNotes());
      return { path: output };
    } finally { source.close(); }
  }
  return { path: output, count: restoreNew(command, input, output) };
}
