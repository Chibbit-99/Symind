import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { localWorkerConfig, makeStoredZip, packageWorkerZip, repository } from '../scripts/package-worker-zip.mjs';

// Inspection of our own deterministic subset for assertions, not an
// extractor or an importer. The separate smoke also uses independent unzip.
function storedEntries(zip: Buffer) {
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  const central = zip.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  let position = 0;
  while (position < central) {
    assert.equal(zip.readUInt32LE(position), 0x04034b50);
    assert.equal(zip.readUInt16LE(position + 8), 0); // STORE
    assert.equal(zip.readUInt16LE(position + 10), 0); // fixed time
    assert.equal(zip.readUInt16LE(position + 12), 0x21); // fixed date
    const nameLength = zip.readUInt16LE(position + 26);
    const dataLength = zip.readUInt32LE(position + 18);
    assert.equal(zip.readUInt16LE(position + 28), 0);
    const nameStart = position + 30;
    const start = nameStart + nameLength;
    const name = zip.toString('utf8', nameStart, start);
    const data = zip.subarray(start, start + dataLength);
    assert.equal(crc32(data), zip.readUInt32LE(position + 14));
    files.set(name, data);
    position = start + dataLength;
  }
  assert.equal(position, central);
  assert.equal(files.size, count);
  return files;
}

function contents(files: Map<string, Buffer>, name: string) {
  const entry = files.get(name);
  assert(entry, `Expected archive entry: ${name}`);
  return entry.toString('utf8');
}

test('deterministic ZIP writer uses fixed metadata, sorted paths and checksummed bytes', () => {
  const files = [
    { name: 'sample/z.js', bytes: Buffer.from('export {};') },
    { name: 'README.md', bytes: Buffer.from('# Example\n') },
  ];
  const zip = makeStoredZip(files);
  assert.deepEqual(zip, makeStoredZip([...files].reverse()));
  assert.deepEqual([...storedEntries(zip)], [
    ['README.md', Buffer.from('# Example\n')], ['sample/z.js', Buffer.from('export {};')],
  ]);
});

test('Worker ZIP build input names reject unsafe, nonportable and ambiguous paths', () => {
  const entry = (name: string) => ({ name, bytes: Buffer.from('fixture') });
  for (const name of ['', '/absolute', '../parent', 'nested/../other', 'nested//invalid', 'nested\\alias', 'D:drive', 'nested/.env', 'nested/aux.txt', 'bad.']) {
    assert.throws(() => makeStoredZip([entry(name)]), /Unsafe or duplicate/);
  }
  assert.throws(() => makeStoredZip([entry('A/file'), entry('a/FILE')]), /Unsafe or duplicate/);
  assert.throws(() => makeStoredZip([entry('A'), entry('a/file')]), /shadow directories/);
  assert.throws(() => makeStoredZip([{ name: 'big', bytes: Buffer.alloc(5 * 1024 * 1024) }]), /size limit/);
});

test('Worker package rebuilds exact public assets and excludes ambient config, secrets and test data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'symind-worker-zip-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, 'first.zip');
  const second = join(root, 'second.zip');
  const receipt = await packageWorkerZip(first);
  assert.deepEqual(await packageWorkerZip(second), receipt);
  await assert.rejects(packageWorkerZip(first), { code: 'EEXIST' });

  const bytes = await readFile(first);
  assert.deepEqual(bytes, await readFile(second));
  const files = storedEntries(bytes);
  assert.deepEqual([...files.keys()], receipt.files);
  const config = JSON.parse(contents(files, 'wrangler.json'));
  assert.deepEqual(config, localWorkerConfig);
  assert.equal(config.main, 'apps/worker/src/index.ts');
  assert.equal(config.d1_databases[0].database_id, '00000000-0000-0000-0000-000000000000');
  assert.equal(config.d1_databases[0].remote, false);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.send_metrics, false);
  assert.equal(config.vars.CANVAS_SCHEDULE_ENABLED, '0');
  for (const key of ['account_id', 'routes', 'workflows', 'triggers']) assert(!Object.hasOwn(config, key));

  assert(files.has(config.main));
  const index = contents(files, 'dist/public/index.html');
  assert.match(index, /<title>Symind/);
  assert.match(index, /rel="manifest" href="\/manifest\.webmanifest"/);
  const manifestFile = 'manifest.webmanifest';
  assert.deepEqual(files.get('dist/public/manifest.webmanifest'),
    await readFile(join(repository, 'apps/web/public', manifestFile)));
  const manifest = JSON.parse(contents(files, 'dist/public/manifest.webmanifest'));
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.deepEqual(manifest.icons, [192, 512].map(size => ({
    src: `/icons/symind-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any',
  })));
  for (const size of [192, 512]) {
    const asset = `icons/symind-${size}.png`;
    const bytes = files.get(`dist/public/${asset}`);
    assert(bytes);
    assert.deepEqual(bytes, await readFile(join(repository, 'apps/web/public', asset)));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
  const main = contents(files, 'dist/public/apps/web/src/main.js');
  assert.match(main, /isHealth/);
  assert.match(main, /['"]\.\/calendar-date-comparison\.js['"]/);
  const dateComparison = contents(files, 'dist/public/apps/web/src/calendar-date-comparison.js');
  assert.match(dateComparison, /['"]\.\.\/\.\.\/\.\.\/packages\/shared\/src\/connector-read-baseline\.mjs['"]/);
  assert.match(dateComparison, /['"]\.\.\/\.\.\/\.\.\/packages\/shared\/src\/connector-read\.js['"]/);
  assert(files.has('dist/public/packages/shared/src/connector-read-baseline.mjs'));
  assert(files.has('dist/public/packages/shared/src/connector-read.js'));
  assert(!files.has('packages/shared/src/connector-read-baseline.mts'));
  assert(!files.has('packages/shared/src/connector-read.ts'));
  assert(files.has('dist/public/packages/shared/src/calendar.js'));
  assert.match(contents(files, 'dist/public/apps/web/src/deadline-paste.js'), /export function parseManualDeadlinePaste/);
  const migrationNames = await readdir(join(repository, 'migrations'));
  assert.deepEqual([...files.keys()].filter(name => name.startsWith('migrations/')),
    migrationNames.filter(name => name.endsWith('.sql')).sort().map(name => `migrations/${name}`));
  for (const name of files.keys()) {
    assert.doesNotMatch(name, /(?:^|\/)(?:\.|node_modules|test|desktop)|(?:sqlite|synthetic|rehearsal|pilot|\.jsonc$)/i);
  }
});

test('Worker package refuses a linked allowlisted file and ignores private or stale checkout artifacts', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'symind-worker-zip-inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['apps/web', 'apps/worker', 'packages/shared', 'migrations', 'docs/engineering/worker-zip.md']) {
    await cp(join(repository, name), join(root, name), { recursive: true });
  }
  for (const name of ['tsconfig.json', 'tsconfig.web.json', 'package.json']) {
    await cp(join(repository, name), join(root, name));
  }
  await mkdir(join(root, 'node_modules'));
  await symlink(join(repository, 'node_modules', 'typescript'), join(root, 'node_modules', 'typescript'), 'dir');
  const synthetic = 'EXCLUDED_FIXTURE_MARKER_NOT_A_CREDENTIAL';
  await writeFile(join(root, '.dev.vars'), synthetic);
  await writeFile(join(root, 'apps', 'web', 'public', '.env'), synthetic);
  await writeFile(join(root, 'apps', 'web', 'src', 'untracked.ts'), `export const fixture = '${synthetic}';\n`);
  await mkdir(join(root, 'dist', 'public'), { recursive: true });
  await writeFile(join(root, 'dist', 'public', 'index.html'), synthetic);
  const output = join(root, 'fixture.zip');
  await packageWorkerZip(output, { sourceRoot: root });
  assert.equal((await readFile(output)).includes(synthetic), false);
  await rm(join(root, 'apps', 'web', 'public', 'style.css'));
  await symlink(join(repository, 'apps', 'web', 'public', 'style.css'), join(root, 'apps', 'web', 'public', 'style.css'));
  await assert.rejects(packageWorkerZip(join(root, 'rejected.zip'), { sourceRoot: root }), /not links/);
});
