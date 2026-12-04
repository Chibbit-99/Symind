import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launchAcceptance, withAcceptanceProfile } from './desktop-staged-acceptance.mjs';
import { acceptancePayloadReceipt } from './stage-desktop-acceptance.mjs';
import {
  assertStagedAcceptance, auditDebTestPackage, buildDebTestPackage, debRelativeInstall,
  dpkgInstall, dpkgPurge, dpkgVerify, prepareDpkgRoot, runTestTool, testPackageName,
} from './desktop-test-package.mjs';

const [, , first, second, option, ...extra] = process.argv;
if (!first || !second || !isAbsolute(first) || !isAbsolute(second) || extra.length ||
    (option !== undefined && (process.platform !== 'linux' || option !== '--github-ubuntu'))) {
  throw new Error('Supply two staged runtimes at absolute paths, with the Linux CI flag only on an ephemeral runner.');
}
const useGithubUbuntu = option === '--github-ubuntu';
if (process.platform === 'linux' && (!useGithubUbuntu || process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || process.env.RUNNER_OS !== 'Linux' ||
    !process.env.RUNNER_TEMP || !isAbsolute(process.env.RUNNER_TEMP))) {
  throw new Error('Linux installer acceptance is restricted to an ephemeral GitHub-hosted Ubuntu runner.');
}
const v1 = '0.0.1';
const v2 = '0.0.2';
const versions = [[await realpath(first), v1], [await realpath(second), v2]];

async function digest(path) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(path)) sha.update(chunk);
  return sha.digest('hex');
}

async function packageFingerprint(path) {
  const before = await lstat(path);
  assert(before.isFile() && before.size > 0 && await realpath(path) === path,
    'Expected a canonical, nonempty desktop test package.');
  const sha256 = await digest(path);
  const after = await lstat(path);
  assert(after.isFile() && after.size === before.size && after.mtimeMs === before.mtimeMs &&
    after.dev === before.dev && after.ino === before.ino,
  'Desktop test package changed during checksum calculation.');
  return { bytes: before.size, sha256 };
}

async function printAcceptedInstallers(packages, kind, acceptance) {
  // Report receipts only after every package and existing acceptance check passes.
  for (const { path, fingerprint } of packages) {
    assert.deepEqual(await packageFingerprint(path), fingerprint, 'Installer bytes changed during acceptance.');
  }
  for (const { path, version, fingerprint } of packages) {
    console.log('Synthetic desktop package receipt: %s', JSON.stringify({
      testOnly: true, kind, platform: process.platform, arch: 'x64', version,
      artifact: basename(path), ...fingerprint, acceptance,
    }));
  }
}

async function archiveReceipt(root) {
  const name = process.platform === 'win32' ? 'Symind' : 'symind';
  const paths = [join(root, 'data', name, 'symind-study.sqlite'), join(root, 'restored.sqlite')];
  return Promise.all(paths.map(async path => {
    const file = await lstat(path);
    assert(file.isFile() && file.size > 0);
    return digest(path);
  }));
}

async function verifyInstalledPayload(runtime, install, version, expectedApp) {
  const installedApp = await acceptancePayloadReceipt(install);
  assert.deepEqual(installedApp, expectedApp, 'Installed synthetic app files differ from the verified staging tree.');
  await assertStagedAcceptance(install, version);
  const executable = process.platform === 'win32' ? 'electron.exe' : 'electron';
  const manifest = 'resources/app/package.json';
  for (const file of [executable, manifest]) assert.equal(await digest(join(install, file)), await digest(join(runtime, file)));
  console.log('Installed synthetic version %s: verified %d exact app files (%d bytes).',
    version, installedApp.length, installedApp.reduce((sum, entry) => sum + entry.bytes, 0));
}

async function linuxInstall(root, env) {
  const runnerTemp = await realpath(process.env.RUNNER_TEMP);
  const within = relative(runnerTemp, root);
  if (!within || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error('The disposable package database must be under runner temporary storage.');
  }
  const installRoot = join(root, 'dpkg-root');
  await prepareDpkgRoot(installRoot);
  const install = join(installRoot, debRelativeInstall);
  let receipt;
  const packages = [];
  try {
    for (const [runtime, version] of versions) {
      const expectedApp = await acceptancePayloadReceipt(runtime);
      console.log(`Building a disposable amd64 Debian package ${version}.`);
      const deb = await buildDebTestPackage(runtime, version, root);
      const fingerprint = await packageFingerprint(deb);
      packages.push({ path: deb, version, fingerprint });
      console.log(`Installing Debian package ${version} (${fingerprint.bytes} bytes).`);
      auditDebTestPackage(deb);
      dpkgInstall(installRoot, deb, 'ci');
      dpkgVerify(installRoot, version);
      await verifyInstalledPayload(runtime, install, version, expectedApp);
      const helper = join(install, 'chrome-sandbox');
      assert.equal(await realpath(helper), helper);
      assert.equal(await digest(helper), await digest(join(runtime, 'chrome-sandbox')));
      // The real Debian install must preserve the verified setuid sandbox.
      const sandbox = await lstat(helper);
      assert(sandbox.isFile() && sandbox.uid === 0 && (sandbox.mode & 0o7777) === 0o4755);
      await launchAcceptance(install, root, env);
    }
    receipt = await archiveReceipt(root);
  } finally {
    try {
      dpkgPurge(installRoot, 'ci');
      assert.equal(existsSync(install), false);
    } finally {
      // Only the fresh dpkg subtree, never the sibling archive or host paths.
      runTestTool('/usr/bin/sudo', ['-n', '--', '/usr/bin/rm', '-rf', '--one-file-system', '--', installRoot]);
    }
  }
  assert.deepEqual(await archiveReceipt(root), receipt);
  console.log('Debian package install, upgrade, executable launch, recovery and purge passed.');
  await printAcceptedInstallers(packages, 'deb', 'isolated dpkg root: install, upgrade, launch, recovery and purge');
}

function registries() {
  const hive = String.raw`Software\Microsoft\Windows\CurrentVersion\Uninstall\SymindSyntheticAcceptanceCI_is1`;
  const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
  const has = root => {
    const result = spawnSync(reg, ['query', `${root}\\${hive}`, '/reg:64'], { shell: false, windowsHide: true, stdio: 'ignore', timeout: 10_000 });
    if (result.status !== 0 && result.status !== 1) throw new Error('Could not inspect the disposable installer registration.');
    return result.status === 0;
  };
  return { user: has('HKCU'), machine: has('HKLM') };
}

async function windowsInstall(root, env) {
  const directory = process.env['ProgramFiles(x86)'];
  if (!directory || !isAbsolute(directory)) throw new Error('Inno Setup 6 missing: Program Files (x86) is not configured.');
  const compiler = join(directory, 'Inno Setup 6', 'ISCC.exe');
  if (!existsSync(compiler)) throw new Error('Inno Setup 6 is required from the Windows CI image; the harness does not fetch installers.');
  assert.deepEqual(registries(), { user: false, machine: false });
  const install = join(root, 'symind-win-test');
  await mkdir(install, { mode: 0o700 });
  const uninstaller = join(install, 'unins000.exe');
  const source = fileURLToPath(new URL('../apps/desktop/dev/windows-synthetic-acceptance.iss', import.meta.url));
  const silent = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];
  let receipt;
  const packages = [];
  try {
    for (const [runtime, version] of versions) {
      const expectedApp = await acceptancePayloadReceipt(runtime);
      await assertStagedAcceptance(runtime, version);
      console.log(`Compiling disposable Windows test installer ${version} with runner Inno Setup 6.`);
      runTestTool(compiler, [
        `/DAcceptanceVersion=${version}`, `/DRuntimeDir=${runtime}`, `/DAcceptanceDir=${install}`, `/O${root}`, source,
      ], { timeout: 240_000 });
      const installer = join(root, `${testPackageName}-${version}.exe`);
      const fingerprint = await packageFingerprint(installer);
      packages.push({ path: installer, version, fingerprint });
      console.log(`Installing Windows package ${version} (${fingerprint.bytes} bytes).`);
      runTestTool(installer, [...silent, `/DIR=${install}`]);
      assert.deepEqual(registries(), { user: true, machine: false });
      await verifyInstalledPayload(runtime, install, version, expectedApp);
      await launchAcceptance(install, root, env);
    }
    receipt = await archiveReceipt(root);
  } finally {
    if (existsSync(uninstaller)) runTestTool(uninstaller, silent);
    // The temporary uninstaller helper may outlive its initial process.
    for (let step = 0; step < 100; step++) {
      if (!existsSync(join(install, 'electron.exe')) && !registries().user) break;
      await wait(150);
    }
  }
  assert.equal(existsSync(join(install, 'electron.exe')), false);
  assert.equal(existsSync(join(install, 'resources', 'app', 'package.json')), false);
  assert.deepEqual(registries(), { user: false, machine: false });
  assert.deepEqual(await archiveReceipt(root), receipt);
  console.log('Current-user Windows install, upgrade, executable launch, recovery and uninstall passed.');
  await printAcceptedInstallers(packages, 'exe', 'current user: install, upgrade, launch, recovery and uninstall');
}

if (!['win32', 'linux'].includes(process.platform)) throw new Error('Unsupported desktop test installer target.');
await withAcceptanceProfile(process.platform === 'win32' ? windowsInstall : linuxInstall);
