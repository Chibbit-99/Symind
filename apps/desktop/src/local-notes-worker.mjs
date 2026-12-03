import { parentPort, workerData } from 'node:worker_threads';
import { runLocalNotes } from './local-notes.mjs';

if (!parentPort) throw new Error('The local notes entry point requires a worker.');
try {
  parentPort.postMessage(runLocalNotes(workerData.archivePath, workerData.request));
} catch {
  parentPort.postMessage({ status: 'failed' });
}
