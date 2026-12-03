import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { releaseBundleNames, verifyReleaseBundle } from '../scripts/verify-release-bundle.mjs';

const version = '1.2.3';
const names = releaseBundleNames(version);
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t: TestContext, ending = '\n') {
  const workspace = await mkdtemp(join(tmpdir(), 'symind-synthetic-release-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const directory = join(workspace, 'candidate');
  await mkdir(directory);
  const receipt = join(directory, 'SHA256SUMS');
  const artifacts = [];
  const rows = [];
  for (const [role, name] of Object.entries(names)) {
    // These are intentionally not executable artifacts or valid archives.
    const data = 'Synthetic identity fixture for ' + role + '\n';
    await writeFile(join(directory, name), data);
    const sha256 = sha(data);
    rows.push(sha256 + '  ' + name);
    artifacts.push({ role, name, bytes: Buffer.byteLength(data), sha256 });
  }
  await writeFile(receipt, rows.join(ending) + ending);
  return { workspace, directory, receipt, rows, artifacts };
}

test('accepts five separately identified files and is deterministic/read-only', async t => {
  const { directory, artifacts } = await fixture(t);
  const before = (await readdir(directory)).sort();
  assert.deepEqual(await verifyReleaseBundle(directory, version), { version, artifacts });
  assert.deepEqual(await verifyReleaseBundle(directory, version), { version, artifacts });
  const script = fileURLToPath(new URL('../scripts/verify-release-bundle.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, directory, version], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { version, artifacts });
  assert.deepEqual((await readdir(directory)).sort(), before);
});

test('accepts consistent CRLF; rejects invalid or mixed versions and filenames', async t => {
  const { directory, artifacts } = await fixture(t, '\r\n');
  assert.deepEqual(await verifyReleaseBundle(directory, version), { version, artifacts });
  for (const bad of ['v1.2.3', '1.2', '01.2.3', '1.2.3\n', '../1.2.3', '1.2.3-test']) {
    await assert.rejects(() => verifyReleaseBundle(directory, bad), /numeric release version/);
  }
  await assert.rejects(() => verifyReleaseBundle(directory, '1.2.4'), /unexpected entry/);
});

test('rejects missing files, extra artifacts and role swaps', async t => {
  const { directory } = await fixture(t);
  const extra = join(directory, 'extra.zip');
  await writeFile(extra, 'not selected');
  await assert.rejects(() => verifyReleaseBundle(directory, version), /unexpected entry/);
  await rm(extra);
  const extension = join(directory, names.extension);
  await rm(extension);
  await assert.rejects(() => verifyReleaseBundle(directory, version), /missing a required entry/);
  await writeFile(extension, 'Synthetic identity fixture for worker\n');
  await assert.rejects(() => verifyReleaseBundle(directory, version), /SHA-256 mismatch/);
  await writeFile(extension, '');
  await assert.rejects(() => verifyReleaseBundle(directory, version), /bounded, nonempty regular/);
});

test('rejects duplicate, missing, unsafe or noncanonical checksum records', async t => {
  const { directory, receipt, rows } = await fixture(t);
  const first = rows[0];
  const last = rows.at(-1);
  assert.ok(first && last);
  const malformed = [
    [first, first, ...rows.slice(2)].join('\n') + '\n',
    rows.slice(1).join('\n') + '\n',
    rows.join('\n'),
    rows.join('\n') + '\n\n',
    first.replace('  ', '  ../') + '\n' + rows.slice(1).join('\n') + '\n',
    first.replace('  ', ' *') + '\n' + rows.slice(1).join('\n') + '\n',
    first.toUpperCase() + '\n' + rows.slice(1).join('\n') + '\n',
    rows.slice(0, -1).join('\r\n') + '\n' + last + '\r\n',
    '\ufeff' + rows.join('\n') + '\n',
  ];
  for (const text of malformed) {
    await writeFile(receipt, text);
    await assert.rejects(() => verifyReleaseBundle(directory, version), /SHA256SUMS/);
  }
  await writeFile(receipt, 'x'.repeat(2049));
  await assert.rejects(() => verifyReleaseBundle(directory, version), /bounded, nonempty regular/);
});

test('rejects linked artifacts and linked candidate directories where symlinks are available', async t => {
  const { workspace, directory } = await fixture(t);
  const outside = join(workspace, 'outside-synthetic');
  const path = join(directory, names.extension);
  await writeFile(outside, 'Synthetic identity fixture for extension\n');
  await rm(path);
  try {
    await symlink(outside, path, 'file');
  } catch (error) {
    if (process.platform === 'win32' && error instanceof Error && 'code' in error && error.code === 'EPERM') {
      t.skip('Windows runner does not permit creating symlinks.');
      return;
    }
    throw error;
  }
  await assert.rejects(() => verifyReleaseBundle(directory, version), /bounded, nonempty regular/);
  const alias = join(workspace, 'alias');
  await symlink(directory, alias, 'junction');
  await assert.rejects(() => verifyReleaseBundle(alias, version), /real candidate directory/);
});

test('rejects hardlinked artifacts rather than hashing through another file name', async t => {
  const { workspace, directory } = await fixture(t);
  const outside = join(workspace, 'outside-synthetic');
  const path = join(directory, names.worker);
  await writeFile(outside, 'Synthetic identity fixture for worker\n');
  await rm(path);
  await link(outside, path);
  await assert.rejects(() => verifyReleaseBundle(directory, version), /bounded, nonempty regular/);
});
