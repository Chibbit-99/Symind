import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertStagedAcceptance, auditDebTestPackage, buildDebTestPackage, debRelativeInstall, dpkgInstall,
  dpkgPurge, dpkgVerify, prepareDpkgRoot, runTestTool, testPackageName,
} from '../scripts/desktop-test-package.mjs';

test('Debian package manager installs, upgrades and purges a disposable package outside simulated user data', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/dpkg-deb'),
}, async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-deb-test-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'dpkg-root');
  await prepareDpkgRoot(root);
  const synthetic = join(fixture, 'synthetic-note');
  await writeFile(synthetic, 'unchanged');
  const mode = process.env.SYMIND_NAMESPACE_DPKG_UNIT === '1' ? 'namespace' : 'unit';
  for (const version of ['0.0.1', '0.0.2']) {
    const fake = join(fixture, `fake-runtime-${version}`);
    const resources = join(fake, 'resources', 'app');
    await mkdir(resources, { recursive: true });
    await writeFile(join(fake, 'electron'), `test bytes ${version}`);
    await writeFile(join(fake, 'chrome-sandbox'), 'not run');
    await writeFile(join(resources, 'package.json'), JSON.stringify({
      name: testPackageName, private: true, version, main: 'dev/archive-staged-entry.mjs',
    }));
    const metadata = await buildDebTestPackage(fake, version, fixture, { runnerOwnership: mode === 'unit' });
    if (mode === 'namespace') auditDebTestPackage(metadata);
    dpkgInstall(root, metadata, mode);
    dpkgVerify(root, version);
    const installed = join(root, debRelativeInstall);
    await assertStagedAcceptance(installed, version);
    assert.equal(await readFile(join(installed, 'electron'), 'utf8'), `test bytes ${version}`);
  }
  dpkgPurge(root, mode);
  assert.equal(existsSync(join(root, debRelativeInstall)), false);
  assert.equal(await readFile(synthetic, 'utf8'), 'unchanged');
});

test('unsigned Windows test installer is per-user and declares only the staged payload files', async () => {
  const template = await readFile(new URL('../apps/desktop/dev/windows-synthetic-acceptance.iss', import.meta.url), 'utf8');
  assert.match(template, /^PrivilegesRequired=lowest$/m);
  assert.match(template, /^AppId=SymindSyntheticAcceptanceCI$/m);
  assert.match(template, /^DefaultDirName=\{#AcceptanceDir\}$/m);
  assert.match(template, /^UsePreviousAppDir=no$/m);
  assert.deepEqual(template.match(/^\[.+\]$/gm), ['[Setup]', '[Files]']);
  assert.match(template, /^Source: "\{#RuntimeDir\}\\\*"; DestDir: "\{app\}";/m);
  assert.doesNotMatch(template, /^(PrivilegesRequiredOverridesAllowed|SignTool)=/m);
});

test('Debian test-package audit refuses symbolic links and maintainer scripts before installation', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/dpkg-deb'),
}, async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-deb-audit-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const runtime = join(fixture, 'runtime');
  const app = join(runtime, 'resources', 'app');
  await mkdir(app, { recursive: true });
  await writeFile(join(runtime, 'chrome-sandbox'), 'not run');
  await writeFile(join(app, 'package.json'), JSON.stringify({
    name: testPackageName, private: true, version: '0.0.1', main: 'dev/archive-staged-entry.mjs',
  }));
  await symlink('chrome-sandbox', join(runtime, 'unexpected-link'));
  const withLink = await buildDebTestPackage(runtime, '0.0.1', fixture);
  assert.throws(() => auditDebTestPackage(withLink), /unexpected paths, ownership or file types/);
  const build = join(fixture, 'deb-tree-0.0.1');
  await rm(join(build, debRelativeInstall, 'unexpected-link'));
  await writeFile(join(build, 'DEBIAN', 'preinst'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const withScript = join(fixture, 'audit-only.deb');
  runTestTool('/usr/bin/dpkg-deb', ['--root-owner-group', '--build', build, withScript]);
  assert.throws(() => auditDebTestPackage(withScript), /unexpected control entries/);
});
