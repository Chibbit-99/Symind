import { Worker } from 'node:worker_threads';
import { backupCheck, isPortableDigest, portablePreflight } from './archive-files.mjs';

function storageError(status) {
  const error = new Error('Local archive storage operation failed.');
  if (status === 'destination_exists') error.code = 'EEXIST';
  if (status === 'invalid_export') error.code = 'INVALID_PORTABLE_EXPORT';
  if (status === 'source_changed') error.code = 'PORTABLE_SOURCE_CHANGED';
  return error;
}

// A fresh local worker handles one job. Selectors are resolved by the trusted
// host first, so no picker handles or paths ever reach the renderer.
export function runArchiveInWorker(command, input, output) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./archive-storage-worker.mjs', import.meta.url), {
      workerData: { command, input, output },
      execArgv: [],
      env: {},
    });
    worker.once('message', result => {
      switch (result?.status) {
        case 'complete': {
          if (command === portablePreflight) {
            if (!isPortableDigest(result.digest)) { reject(storageError()); return; }
            resolve({ digest: result.digest });
          } else if (command === 'restore-json' || command === 'restore-sqlite' || command === backupCheck) {
            if (!Number.isSafeInteger(result.count) || result.count < 0) {
              reject(storageError());
              return;
            }
            resolve({ count: result.count });
          } else {
            resolve({});
          }
          return;
        }
        case 'destination_exists':
        case 'invalid_export':
        case 'source_changed':
          reject(storageError(result.status));
          return;
        default:
          reject(storageError());
      }
    });
    worker.once('messageerror', () => reject(storageError()));
    worker.once('error', () => reject(storageError()));
    // A worker that exits without responding must not leave the desktop busy.
    // Normal completion delivers the message before exit settles the promise.
    worker.once('exit', () => reject(storageError()));
  });
}

// Separate notes worker with no picker access. The archive path is provided by
// the native host, never by the panel or an ordinary browser.
export function runNotesInWorker(archivePath, request) {
  return new Promise(resolve => {
    const failed = () => resolve({ status: 'failed' });
    try {
      const worker = new Worker(new URL('./local-notes-worker.mjs', import.meta.url), {
        workerData: { archivePath, request },
        execArgv: [],
        env: {},
      });
      worker.once('message', resolve);
      worker.once('messageerror', failed);
      worker.once('error', failed);
      worker.once('exit', failed);
    } catch {
      failed();
    }
  });
}
