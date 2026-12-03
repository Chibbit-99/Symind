import { Worker } from 'node:worker_threads';

function storageError(status) {
  const error = new Error('Local archive storage operation failed.');
  if (status === 'destination_exists') error.code = 'EEXIST';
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
          if (command === 'restore-json' || command === 'restore-sqlite') {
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
          reject(storageError('destination_exists'));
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
