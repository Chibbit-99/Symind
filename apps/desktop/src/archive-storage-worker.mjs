import { parentPort, workerData } from 'node:worker_threads';
import { archiveFileOperation, portablePreflight } from './archive-files.mjs';

if (!parentPort) throw new Error('The archive storage entry point requires a worker.');

try {
  const { command, input, output } = workerData;
  const result = archiveFileOperation(command, input, output);
  // Only the trusted host sees the byte digest, solely to bind a later restore.
  // No paths, note values, or platform errors leave this worker.
  if (command === portablePreflight) parentPort.postMessage({ status: 'complete', digest: result.digest });
  else parentPort.postMessage(result.count === undefined ? { status: 'complete' } : { status: 'complete', count: result.count });
} catch (error) {
  const status = error?.code === 'EEXIST' ? 'destination_exists' :
    error?.code === 'INVALID_PORTABLE_EXPORT' ? 'invalid_export' :
      error?.code === 'PORTABLE_SOURCE_CHANGED' ? 'source_changed' : 'failed';
  parentPort.postMessage({ status });
}
