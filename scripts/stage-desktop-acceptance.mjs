import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, open, opendir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
const acceptanceFiles = [
  'dev/appimage-acceptance-policy.mjs',
  'dev/archive-staged-entry.mjs',
  'dev/archive-window.mjs',
  'dev/archive-window-policy.mjs',
  'dev/archive-preload.cjs',
  'renderer/archive.html',
  'renderer/archive.css',
  'renderer/archive.js',
  'renderer/notes.js',
  'src/archive-actions.mjs',
  'src/archive-files.mjs',
  'src/archive-host.mjs',
  'src/archive-path.mjs',
  'src/archive-pickers.mjs',
  'src/archive-storage.mjs',
  'src/archive-storage-worker.mjs',
  'src/local-notes.mjs',
  'src/local-notes-worker.mjs',
  'src/study-store.mjs',
];

export function acceptanceExecutable(runtime) {
  if (process.platform === 'win32') return join(runtime, 'electron.exe');
  if (process.platform === 'linux') return join(runtime, 'electron');
  throw new Error('Only Linux and Windows desktop acceptance are supported.');
}

async function treeBytes(root) {
  let bytes = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) bytes += await treeBytes(path);
    else if (entry.isFile()) bytes += (await lstat(path)).size;
    else throw new Error('Staged acceptance requires regular files and directories.');
  }
  return bytes;
}

const payloadPaths = [...acceptanceFiles, 'package.json'].sort();
const payloadDirectories = new Map([['.', new Set()]]);
for (const name of payloadPaths) {
  const parent = dirname(name);
  if (parent === '.') payloadDirectories.get('.').add(name);
  else {
    payloadDirectories.get('.').add(parent);
    if (!payloadDirectories.has(parent)) payloadDirectories.set(parent, new Set());
    payloadDirectories.get(parent).add(name.slice(parent.length + 1));
  }
}
const maxAppBytes = 512 * 1024;

async function requireDirectory(path) {
  if (!(await lstat(path)).isDirectory()) throw new Error('Expected ordinary synthetic payload directories.');
}

// The entire staged Electron 'resources/app' is flat within these three
// known subdirectories. Reject a different tree without opening its files.
export async function acceptancePayloadReceipt(runtime) {
  const resources = join(runtime, 'resources');
  const app = join(resources, 'app');
  await requireDirectory(runtime);
  await requireDirectory(resources);
  for (const [relative, names] of payloadDirectories) {
    const folder = join(app, relative);
    await requireDirectory(folder);
    const expected = new Set(names);
    for await (const entry of await opendir(folder)) {
      if (!expected.delete(entry.name)) throw new Error('Unexpected synthetic app payload entry.');
    }
    if (expected.size) throw new Error('Missing synthetic app payload entry.');
  }

  const receipt = [];
  let bytes = 0;
  for (const name of payloadPaths) {
    const path = join(app, name);
    const listed = await lstat(path);
    if (!listed.isFile() || listed.nlink !== 1) throw new Error('Expected unlinked regular synthetic payload files.');
    bytes += listed.size;
    if (bytes > maxAppBytes) throw new Error('Synthetic app payload exceeds its byte limit.');
    const file = await open(path, 'r');
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== listed.dev || opened.ino !== listed.ino ||
        opened.size !== listed.size || opened.mtimeMs !== listed.mtimeMs) {
        throw new Error('Synthetic app payload changed during verification.');
      }
      // Read at most the checked length plus one byte even if a file grows
      // while open. A short or extra read is a failure, not a new receipt.
      const data = Buffer.alloc(listed.size + 1);
      let count = 0;
      while (count < data.length) {
        const { bytesRead } = await file.read(data, count, data.length - count, count);
        if (bytesRead === 0) break;
        count += bytesRead;
      }
      const finished = await file.stat();
      if (count !== listed.size || finished.size !== listed.size || finished.mtimeMs !== listed.mtimeMs) {
        throw new Error('Synthetic app payload changed during verification.');
      }
      receipt.push({ name, bytes: count, sha256: createHash('sha256').update(data.subarray(0, count)).digest('hex') });
    } finally {
      await file.close();
    }
  }
  return receipt;
}

// The runtime argument belongs to the caller: CI supplies a verified, newly
// extracted official ZIP. No fetch, installer, ASAR or package manager here.
export async function stageDesktopAcceptance(runtime, version, sourceRoot = source) {
  if (!['0.0.1', '0.0.2'].includes(version)) throw new Error('Unknown acceptance version.');
  if (!(await lstat(runtime)).isDirectory() || !(await lstat(acceptanceExecutable(runtime))).isFile()) {
    throw new Error('A fresh runtime directory is required.');
  }
  const resources = join(runtime, 'resources');
  if (!(await lstat(resources)).isDirectory()) throw new Error('The runtime Resources folder is missing.');
  const existing = await readdir(resources);
  if (existing.some(name => ['app', 'app.asar'].includes(name.toLowerCase()))) {
    throw new Error('Refusing to replace an existing app payload.');
  }
  const runtimeBytes = await treeBytes(runtime);
  const staged = join(resources, 'app');
  await mkdir(staged);
  for (const name of acceptanceFiles) {
    const from = join(sourceRoot, name);
    if (!(await lstat(from)).isFile()) throw new Error('Acceptance inputs must be regular files.');
    const to = join(staged, name);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
  await writeFile(join(staged, 'package.json'), `${JSON.stringify({
    name: 'symind-synthetic-acceptance', private: true, version, main: 'dev/archive-staged-entry.mjs',
  }, null, 2)}\n`, { flag: 'wx' });
  return { runtimeBytes, payloadBytes: await treeBytes(staged) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The harness imports the function directly; this diagnostic is usable
  // locally when checking the stages independently.
  const [, , runtime, version] = process.argv;
  const { runtimeBytes, payloadBytes } = await stageDesktopAcceptance(runtime, version);
  console.log(`Staged ${version}: ${runtimeBytes} extracted runtime bytes + ${payloadBytes} application bytes.`);
}
