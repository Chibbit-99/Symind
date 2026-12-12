import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

export const repository = fileURLToPath(new URL('../', import.meta.url));
export const wranglerVersion = '4.170.0';
export const maxZipBytes = 5 * 1024 * 1024;
const maxFiles = 250;
const dosDate = 0x21; // 1980-01-01 00:00, independent of locale and file mtime.
const utf8Flag = 0x0800;
const workerModules = [
  'auth.ts', 'canvas-activity.ts', 'canvas-cache.ts', 'canvas-config.ts',
  'canvas-snapshot.ts', 'canvas-today.ts', 'inbox.ts', 'index.ts',
  'scheduled-dispatch.ts', 'scheduler-gate.ts', 'school-day-goal.ts',
];
const sharedModules = ['calendar.ts', 'contracts.ts', 'weekday-schedule.ts'];
const webOnlySharedModules = ['connector-read.ts', 'connector-read-baseline.mts'];
const publicFiles = [
  'index.html', 'style.css', '_headers', 'symind-sw.js', 'manifest.webmanifest',
  'icons/symind-192.png', 'icons/symind-512.png',
];
const webModules = [
  'appearance.ts', 'calendar-date-comparison.ts', 'calendar-import-store.ts', 'calendar.ts', 'canvas-activity.ts', 'canvas-today.ts',
  'canvas.ts', 'deadline-paste.ts', 'focus-timer.ts', 'goals.ts', 'inbox.ts', 'main.ts', 'manual-deadline-ics.ts', 'next-study-action.ts', 'owner-initial-fragment.ts', 'planner-store.ts', 'planner.ts', 'practice-target.ts', 'quick-review.ts', 'study-slot.ts', 'subjects-summary.ts', 'weekly-agenda.ts',
];

const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
const safePart = name => /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(name) && !name.endsWith('.') &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
const safeName = name => typeof name === 'string' && name.length <= 240 && name.split('/').every(safePart);

export const localWorkerConfig = Object.freeze({
  name: 'symind-self-host',
  main: 'apps/worker/src/index.ts',
  compatibility_date: '2026-11-28',
  workers_dev: false,
  preview_urls: false,
  send_metrics: false,
  vars: { CANVAS_SCHEDULE_ENABLED: '0' },
  assets: { directory: './dist/public', binding: 'ASSETS', run_worker_first: ['/api', '/api/*'] },
  d1_databases: [{
    binding: 'DB', database_name: 'symind-local', database_id: '00000000-0000-0000-0000-000000000000',
    migrations_dir: 'migrations', remote: false,
  }],
});

async function checkedFile(root, name) {
  if (!safeName(name)) throw new Error('Invalid Worker ZIP input name.');
  const full = join(root, name);
  const info = await lstat(full);
  if (!info.isFile() || info.size > maxZipBytes || await realpath(full) !== full) {
    throw new Error('Worker ZIP inputs must be bounded regular files, not links.');
  }
  const contents = await readFile(full);
  if (contents.length !== info.size) throw new Error('Worker ZIP input changed during packaging.');
  return contents;
}

async function emittedFiles(root, path) {
  const folder = join(root, path);
  if (await realpath(folder) !== folder) throw new Error('Compiled asset directory is not canonical.');
  const entries = await readdir(folder, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!safePart(entry.name)) throw new Error('Unexpected compiled web asset name.');
    const name = `${path}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await emittedFiles(root, name));
    else if (entry.isFile() && (extname(entry.name) === '.js' || name === 'packages/shared/src/connector-read-baseline.mjs')) {
      files.push(name);
    }
    else throw new Error('Unexpected compiled web asset type.');
  }
  return files;
}

// Narrow ZIP32 STORE writer: bounded ASCII paths, no symlinks, directories,
// extras, archive comments, timestamps from the host, or compression variance.
export function makeStoredZip(entries) {
  if (!entries.length || entries.length > maxFiles) throw new Error('Invalid Worker ZIP entry count.');
  const seen = new Set();
  for (const { name, bytes } of entries) {
    if (!safeName(name) || seen.has(name.toLowerCase()) || !Buffer.isBuffer(bytes) || bytes.length > maxZipBytes) {
      throw new Error('Unsafe or duplicate Worker ZIP entry.');
    }
    seen.add(name.toLowerCase());
  }
  if ([...seen].some(name => name.split('/').some((_, i, parts) => i > 0 && seen.has(parts.slice(0, i).join('/'))))) {
    throw new Error('Worker ZIP entries cannot shadow directories.');
  }

  const local = [];
  const central = [];
  let offset = 0;
  let centralSize = 0;
  for (const { name, bytes } of [...entries].sort((a, b) => compare(a.name, b.name))) {
    const encoded = Buffer.from(name, 'utf8');
    const check = crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(utf8Flag, 6);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(check, 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(encoded.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4, 28);
    record.writeUInt32LE(offset, 42);
    local.push(header, encoded, bytes);
    central.push(record, encoded);
    offset += header.length + encoded.length + bytes.length;
    centralSize += record.length + encoded.length;
    if (offset + centralSize + 22 > maxZipBytes) throw new Error('Worker ZIP exceeds its size limit.');
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

export async function packageWorkerZip(output, { sourceRoot = repository } = {}) {
  if (!isAbsolute(output) || extname(output) !== '.zip') throw new Error('Use an absolute path for a new .zip output.');
  const root = await realpath(sourceRoot);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'symind-worker-build-')));
  try {
    const assets = join(scratch, 'public');
    // Stage the exact source inputs before compiling, so untracked files,
    // symlinks and stale output in the checkout cannot expand the web bundle.
    for (const name of [
      'tsconfig.json', 'tsconfig.web.json',
      ...webModules.map(file => `apps/web/src/${file}`),
      ...[...sharedModules, ...webOnlySharedModules].map(file => `packages/shared/src/${file}`),
    ]) {
      const staged = join(scratch, name);
      await mkdir(dirname(staged), { recursive: true });
      await writeFile(staged, await checkedFile(root, name), { flag: 'wx' });
    }
    await writeFile(join(scratch, 'package.json'), '{"private":true,"type":"module"}\n', { flag: 'wx' });
    execFileSync(process.execPath, [
      join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(scratch, 'tsconfig.web.json'), '--outDir', assets,
    ], { cwd: scratch, timeout: 60_000, stdio: 'pipe', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    const entries = [];
    const copy = async (base, name, storedName = name) =>
      entries.push({ name: storedName, bytes: await checkedFile(base, name) });
    for (const name of workerModules) await copy(root, `apps/worker/src/${name}`);
    for (const name of sharedModules) await copy(root, `packages/shared/src/${name}`);
    for (const name of publicFiles) await copy(root, `apps/web/public/${name}`, `dist/public/${name}`);
    for (const dir of ['apps/web/src', 'packages/shared/src']) {
      for (const name of await emittedFiles(assets, dir)) await copy(assets, name, `dist/public/${name}`);
    }
    const migrations = (await readdir(join(root, 'migrations'))).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort(compare);
    if (!migrations.length || migrations.some((name, i) => Number(name.slice(0, 4)) !== i + 1)) {
      throw new Error('Missing or non-contiguous Worker D1 migrations.');
    }
    for (const name of migrations) await copy(root, `migrations/${name}`);
    await copy(root, 'docs/engineering/worker-zip.md', 'README.md');
    entries.push({ name: 'wrangler.json', bytes: Buffer.from(`${JSON.stringify(localWorkerConfig, null, 2)}\n`) });
    const bytes = makeStoredZip(entries);
    await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
    return {
      files: entries.map(entry => entry.name).sort(compare),
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , output, ...extra] = process.argv;
  if (!output || extra.length) throw new Error('Usage: node scripts/package-worker-zip.mjs <new .zip path>');
  const receipt = await packageWorkerZip(resolve(output));
  console.log(`Created local Worker ZIP: ${receipt.files.length} files, ${receipt.size} bytes, SHA-256 ${receipt.sha256}.`);
}
