import { spawnSync } from 'node:child_process';
import { chmod, cp, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const testPackageName = 'symind-synthetic-acceptance';
export const debRelativeInstall = `opt/${testPackageName}`;

export function runTestTool(program, args, { timeout = 120_000, quiet = false } = {}) {
  const result = spawnSync(program, args, { shell: false, timeout, windowsHide: true, stdio: quiet ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('A synthetic package tool failed.');
  return result.stdout;
}

export async function assertStagedAcceptance(runtime, version) {
  if (!['0.0.1', '0.0.2'].includes(version)) throw new Error('Unknown acceptance version.');
  const manifest = JSON.parse(await readFile(join(runtime, 'resources', 'app', 'package.json'), 'utf8'));
  if (manifest.name !== testPackageName || manifest.version !== version || manifest.private !== true ||
      manifest.main !== 'dev/archive-staged-entry.mjs') throw new Error('Expected a previously staged synthetic runtime.');
}

export async function buildDebTestPackage(runtime, version, output, { runnerOwnership = false } = {}) {
  await assertStagedAcceptance(runtime, version);
  const build = join(output, `deb-tree-${version}`);
  await mkdir(build, { mode: 0o700 });
  const control = join(build, 'DEBIAN');
  await mkdir(control, { mode: 0o755 });
  await writeFile(join(control, 'control'), [
    `Package: ${testPackageName}`,
    `Version: ${version}`,
    'Section: misc',
    'Priority: optional',
    'Architecture: amd64',
    'Maintainer: Symind test fixture',
    'Description: Disposable synthetic archive installer acceptance fixture',
    ' Not for deployment or use with personal study data.',
    '',
  ].join('\n'), { flag: 'wx' });
  const install = join(build, debRelativeInstall);
  await mkdir(join(build, 'opt'), { mode: 0o755 });
  await cp(runtime, install, { recursive: true, force: false, errorOnExist: true });
  await chmod(install, 0o755);
  // Verify the expected Chromium sandbox file is ordinary before setting its
  // packaged metadata. Do not switch off sandboxing in the application.
  const sandbox = join(install, 'chrome-sandbox');
  if (!(await lstat(sandbox)).isFile()) throw new Error('Missing runtime sandbox helper.');
  await chmod(sandbox, 0o4755);
  // The packaged parent paths are world-traversable; output itself is private.
  await chmod(build, 0o755);
  const deb = join(output, `${testPackageName}_${version}_amd64.deb`);
  const owner = runnerOwnership ? [] : ['--root-owner-group'];
  runTestTool('/usr/bin/dpkg-deb', [...owner, '-Zzstd', '-z3', '--build', build, deb]);
  return deb;
}

export async function prepareDpkgRoot(root) {
  await mkdir(join(root, 'var', 'lib', 'dpkg'), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'var', 'lib', 'dpkg', 'status'), '', { flag: 'wx' });
}

// Validate package metadata and every archived path before CI elevates dpkg.
// No maintainer scripts, links, special files or paths outside the test app.
export function auditDebTestPackage(deb) {
  const control = spawnSync('/usr/bin/dpkg-deb', ['--ctrl-tarfile', deb], {
    shell: false, stdio: 'pipe', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  if (control.error || control.status !== 0) throw new Error('Could not read test package control data.');
  const entries = spawnSync('/usr/bin/tar', ['--list', '--file=-'], {
    shell: false, input: control.stdout, encoding: 'utf8', timeout: 30_000,
  });
  if (entries.error || entries.status !== 0 || entries.stdout.trim().split('\n').sort().join(' ') !== './ ./control') {
    throw new Error('The test package has unexpected control entries.');
  }
  const files = runTestTool('/usr/bin/dpkg-deb', ['--contents', deb], { quiet: true }).trimEnd().split('\n');
  const allowed = name => {
    if (name === './' || name === './opt/') return true;
    if (name === `./${debRelativeInstall}/`) return true;
    if (!name.startsWith(`./${debRelativeInstall}/`)) return false;
    return name.slice(debRelativeInstall.length + 3).replace(/\/$/, '').split('/').every(segment =>
      /^[a-zA-Z0-9._-]+$/.test(segment) && segment !== '.' && segment !== '..');
  };
  if (!files.length || files.some(line => {
    const row = /^([d-])[rwxStTs-]{9}\s+root\/root\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+)$/u.exec(line);
    return !row || !allowed(row[2]);
  })) throw new Error('Test package payload has unexpected paths, ownership or file types.');
}

function dpkg(root, args, mode) {
  const options = [`--root=${root}`, `--admindir=${join(root, 'var', 'lib', 'dpkg')}`, `--log=${join(root, 'dpkg.log')}`];
  if (mode === 'ci') runTestTool('/usr/bin/sudo', ['-n', '--', '/usr/bin/dpkg', ...options, ...args]);
  else if (mode === 'namespace') runTestTool('/usr/bin/unshare', ['--user', '--map-root-user', '/usr/bin/dpkg', ...options, ...args]);
  else if (mode === 'unit') runTestTool('/usr/bin/dpkg', [...options, '--force-not-root', ...args]);
  else throw new Error('An explicit disposable dpkg mode is required.');
}

export function dpkgInstall(root, deb, mode) {
  dpkg(root, ['--install', deb], mode);
}

export function dpkgVerify(root, version) {
  // dpkg expands these two fields; JavaScript must pass them literally.
  const format = ['-f=', '$', '{Status} ', '$', '{Version}'].join('');
  const status = runTestTool('/usr/bin/dpkg-query', [
    `--admindir=${join(root, 'var', 'lib', 'dpkg')}`, '-W', format, testPackageName,
  ], { quiet: true });
  if (status !== `install ok installed ${version}`) throw new Error('Synthetic install version mismatch.');
}

export function dpkgPurge(root, mode) {
  dpkg(root, ['--purge', testPackageName], mode);
}
