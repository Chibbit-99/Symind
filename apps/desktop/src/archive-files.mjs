import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { MAX_NOTES_EXPORT_BYTES, openStudyStore, validateNotesExport, verifyStudyBackup } from './study-store.mjs';

export const backupCheck = 'verify-backup';
const commands = new Set(['backup', 'export', 'restore-sqlite', 'restore-json', backupCheck]);
// This is a host-to-worker command, never accepted by the renderer bridge.
export const portablePreflight = 'validate-restore-json';
export const isPortableDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const portableError = code => Object.assign(new Error('Portable notes could not be recovered.'), { code });

export function isArchiveCommand(command) {
  return commands.has(command);
}

function existingFile(path) {
  if (!lstatSync(path).isFile()) throw new Error('Choose an existing regular local file, not a link or device.');
  return path;
}

export function readExport(path) {
  const listed = lstatSync(path);
  if (!listed.isFile() || listed.size > MAX_NOTES_EXPORT_BYTES) throw portableError('INVALID_PORTABLE_EXPORT');
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 :
    ((constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
  const fd = openSync(path, flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.dev !== listed.dev || info.ino !== listed.ino ||
      info.size !== listed.size || info.mtimeMs !== listed.mtimeMs) throw portableError('INVALID_PORTABLE_EXPORT');
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    const after = fstatSync(fd);
    if (length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      throw portableError('INVALID_PORTABLE_EXPORT');
    }
    const data = bytes.subarray(0, length);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { throw portableError('INVALID_PORTABLE_EXPORT'); }
    return { text, digest: createHash('sha256').update(data).digest('hex') };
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

function restoreNew(command, source, target, expectedDigest) {
  let text = null;
  if (command === 'restore-json') {
    let current;
    try { current = readExport(source); }
    catch (error) {
      if (expectedDigest !== undefined) throw portableError('PORTABLE_SOURCE_CHANGED');
      throw error;
    }
    if (expectedDigest !== undefined && current.digest !== expectedDigest) throw portableError('PORTABLE_SOURCE_CHANGED');
    text = current.text;
  } else existingFile(source);
  const fd = openSync(target, 'wx', 0o600); // Reserve a new target without replacing any file.
  try {
    closeSync(fd);
    const db = openStudyStore(target);
    try {
      return text === null ? db.restoreBackupIntoEmptyArchive(source) : db.restoreNotesIntoEmptyArchive(text);
    } finally { db.close(); }
  } catch (error) { removeFailedOutput(target, error); }
}

function backupFileIdentity(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
    (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(path) || path.slice(2).includes(':')))) {
    throw new Error('Expected a local archive path.');
  }
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.dev <= 0n || file.ino <= 0n) throw new Error('Could not identify the archive.');
  return file;
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function checkDetachedBackup(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).length !== 2 ||
    !Object.hasOwn(input, 'selected') || !Object.hasOwn(input, 'archivePath')) {
    throw new Error('Expected a selected detached backup and configured archive.');
  }
  const current = backupFileIdentity(input.archivePath);
  const selected = backupFileIdentity(input.selected);
  if (sameIdentity(current, selected)) throw new Error('The current archive is not a detached backup.');
  // For closed, stable copies: this is not atomic against malicious path swaps.
  const count = verifyStudyBackup(input.selected, { dev: selected.dev, ino: selected.ino });
  const afterward = backupFileIdentity(input.selected);
  if (!sameIdentity(current, backupFileIdentity(input.archivePath)) || !sameIdentity(selected, afterward) ||
    selected.size !== afterward.size || selected.mtimeNs !== afterward.mtimeNs || selected.ctimeNs !== afterward.ctimeNs) {
    throw new Error('An archive changed during verification.');
  }
  return { count };
}

// Runs only in a trusted local host, never in the web app or renderer.
export function archiveFileOperation(command, input, output) {
  if (command === backupCheck) {
    if (output !== undefined) throw new Error('Verification does not write to a destination.');
    return checkDetachedBackup(input);
  }
  if (typeof input !== 'string' || !isAbsolute(input)) throw new Error('Expected an absolute local path.');
  if (command === portablePreflight && output === undefined) {
    const source = readExport(input);
    try { validateNotesExport(source.text); }
    catch { throw portableError('INVALID_PORTABLE_EXPORT'); }
    return { digest: source.digest };
  }
  if (!isArchiveCommand(command)) throw new Error('Expected an archive command.');
  let expectedDigest;
  if (command === 'restore-json' && output && typeof output === 'object' &&
    Object.getPrototypeOf(output) === Object.prototype && Object.keys(output).length === 2 &&
    Object.hasOwn(output, 'target') && isPortableDigest(output.digest)) {
    expectedDigest = output.digest;
    output = output.target;
  }
  if (typeof output !== 'string' || !isAbsolute(output)) throw new Error('Expected an absolute local output path.');
  if (command === 'backup' || command === 'export') {
    const source = openStudyStore(existingFile(input), { readOnly: true });
    try {
      if (command === 'backup') return { path: source.backupToNewFolder(output) };
      writeNewExport(output, source.exportNotes());
      return { path: output };
    } finally { source.close(); }
  }
  return { path: output, count: restoreNew(command, input, output, expectedDigest) };
}
