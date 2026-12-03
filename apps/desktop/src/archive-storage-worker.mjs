import { parentPort, workerData } from 'node:worker_threads';
import { archiveFileOperation } from './archive-files.mjs';

if (!parentPort) throw new Error('The archive storage entry point requires a worker.');

try {
  const { command, input, output } = workerData;
  const { count } = archiveFileOperation(command, input, output);
  // Redact filenames, note values, and OS error details at the worker boundary.
  parentPort.postMessage(count === undefined ? { status: 'complete' } : { status: 'complete', count });
} catch (error) {
  parentPort.postMessage({ status: error?.code === 'EEXIST' ? 'destination_exists' : 'failed' });
}
