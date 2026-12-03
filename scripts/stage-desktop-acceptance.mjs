import { copyFile, lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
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
