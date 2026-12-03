import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-expect-error JavaScript entry point with no declarations.
import { packageExtensionZip } from '../scripts/package-extension-zip.mjs';

const repositoryExtension = fileURLToPath(new URL('../apps/extension/', import.meta.url));
const packageScript = fileURLToPath(new URL('../scripts/package-extension-zip.mjs', import.meta.url));
const files = ['manifest.json', 'popup.css', 'popup.html', 'popup.js', 'selection.js'];

async function temporary(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'symind-extension-zip-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t: TestContext) {
  const root = await temporary(t);
  const extension = join(root, 'apps', 'extension');
  await mkdir(extension, { recursive: true });
  for (const name of files) {
    await copyFile(join(repositoryExtension, name), join(extension, name));
  }
  return { root, extension };
}

test('extension ZIP is deterministic, ignores unexpected files, and never overwrites', async (t) => {
  const { root, extension } = await fixture(t);
  const a = join(root, 'first.zip');
  const b = join(root, 'second.zip');
  const first = await packageExtensionZip(a, { sourceRoot: root });

  const old = new Date(2011, 5, 8);
  await utimes(join(extension, 'popup.js'), old, old);
  await writeFile(join(extension, '.env'), 'SYNTHETIC_TEST_MARKER=must-not-leave-source');
  await mkdir(join(extension, 'nested'));
  await writeFile(join(extension, 'nested', 'manifest.json'), '{}');

  const second = await packageExtensionZip(b, { sourceRoot: root });
  const archive = await readFile(a);
  assert.deepEqual(await readFile(b), archive);
  assert.deepEqual(second, first);
  assert.deepEqual(first.files, files);
  assert.equal(first.size, archive.length);
  assert.equal(first.sha256, createHash('sha256').update(archive).digest('hex'));
  assert.equal(archive.includes('SYNTHETIC_TEST_MARKER'), false);
  await assert.rejects(packageExtensionZip(a, { sourceRoot: root }), { code: 'EEXIST' });
  assert.deepEqual(await readFile(a), archive);
});

test('extension ZIP rejects missing, giant, or invalid required inputs without writing output', async (t) => {
  const { root, extension } = await fixture(t);
  const output = join(root, 'result.zip');
  await rm(join(extension, 'selection.js'));
  await assert.rejects(packageExtensionZip(output, { sourceRoot: root }), { code: 'ENOENT' });
  await writeFile(join(extension, 'selection.js'), Buffer.alloc(256 * 1024 + 1));
  await assert.rejects(packageExtensionZip(output, { sourceRoot: root }), /bounded regular files/);
  await copyFile(join(repositoryExtension, 'selection.js'), join(extension, 'selection.js'));
  await writeFile(
    join(extension, 'manifest.json'),
    '{"manifest_version": 3, "action":{"default_popup":"not-packaged.html"}}',
  );
  await assert.rejects(packageExtensionZip(output, { sourceRoot: root }), /bundled root popup/);
  await assert.rejects(access(output, constants.F_OK), { code: 'ENOENT' });
});

test('extension ZIP refuses linked inputs on Linux', { skip: process.platform !== 'linux' }, async (t) => {
  const { root, extension } = await fixture(t);
  const outside = join(root, 'synthetic-unlisted.js');
  const source = join(extension, 'popup.js');
  await writeFile(outside, 'synthetic fixture outside the extension root');
  await rm(source);
  await symlink(outside, source);
  const output = join(root, 'result.zip');
  await assert.rejects(packageExtensionZip(output, { sourceRoot: root }), /must not be links/);
  await assert.rejects(access(output, constants.F_OK), { code: 'ENOENT' });
});

test('CLI ZIP extracts as the exact live extension at archive root', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await temporary(t);
  const output = join(root, 'extension.zip');
  const extracted = join(root, 'unpacked');
  const options = { cwd: root, encoding: 'utf8' as const, timeout: 30_000 };

  // Extract only the archive this test just built from the local source.
  const receipt = execFileSync(process.execPath, [packageScript, output], options);
  const archive = await readFile(output);
  assert.match(receipt, /Created local extension ZIP: 5 files/);
  assert(receipt.includes(createHash('sha256').update(archive).digest('hex')));
  execFileSync('/usr/bin/unzip', ['-tqq', output], options);
  const members = execFileSync('/usr/bin/unzip', ['-Z1', output], options).trim().split('\n');
  assert.deepEqual(members, files);

  await mkdir(extracted);
  execFileSync('/usr/bin/unzip', ['-qq', output, '-d', extracted], options);
  const entries = await readdir(extracted, { withFileTypes: true });
  assert(entries.every((item) => item.isFile()));
  assert.deepEqual(entries.map((item) => item.name).sort(), files);
  for (const name of files) {
    assert.deepEqual(await readFile(join(extracted, name)), await readFile(join(repositoryExtension, name)));
  }

  const manifest = JSON.parse(await readFile(join(extracted, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.equal(manifest.incognito, 'not_allowed');
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting']);
  for (const key of ['background', 'content_scripts', 'host_permissions', 'optional_host_permissions', 'optional_permissions']) {
    assert.equal(Object.hasOwn(manifest, key), false);
  }
  assert.match(await readFile(join(extracted, 'popup.html'), 'utf8'), /href="popup\.css"/);
  assert.match(await readFile(join(extracted, 'popup.html'), 'utf8'), /src="popup\.js"/);
  assert.match(await readFile(join(extracted, 'popup.js'), 'utf8'), /from '\.\/selection\.js'/);
});
