import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import {
  assertStagedAcceptance, auditDebTestPackage, debRelativeInstall, dpkgInstall, dpkgPurge,
  dpkgVerify, prepareDpkgRoot, runTestTool, testPackageName,
} from './desktop-test-package.mjs';

const versions = ['0.0.1', '0.0.2'];
const shaSyntax = /^[0-9a-f]{64}$/u;
const maximumPackageBytes = 512 * 1024 * 1024;
const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const applicationFiles = ['electron', 'chrome-sandbox', 'resources/app/package.json'];

function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fingerprint(path, maxBytes = Number.POSITIVE_INFINITY) {
  const before = await lstat(path);
  assert(before.isFile() && before.size > 0 && before.size <= maxBytes && await realpath(path) === path,
    'Expected a bounded canonical regular file, not a link.');
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  const after = await lstat(path);
  assert(after.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
  'File changed while reading.');
  return { bytes: before.size, sha256: hash.digest('hex') };
}

function assertExactControl(path, version) {
  auditDebTestPackage(path);
  // The shared audit checks the entry names. Also reject a linked/special
  // control file before asking dpkg to read its fields.
  const archive = spawnSync('/usr/bin/dpkg-deb', ['--ctrl-tarfile', path], {
    shell: false, stdio: 'pipe', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  assert(!archive.error && archive.status === 0, 'Could not inspect synthetic control types.');
  const entries = spawnSync('/usr/bin/tar', ['--list', '--verbose', '--file=-'], {
    shell: false, input: archive.stdout, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  const types = entries.stdout?.trimEnd().split('\n').map(row =>
    /^([d-])[rwx-]{9}\s+root\/root\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(\.\/(?:control)?)$/u.exec(row))
    .map(match => match && match[1] + ':' + match[2]).sort();
  assert(!entries.error && entries.status === 0 && types?.join(' ') === '-:./control d:./',
    'Expected only a root-owned ordinary control file.');
  const actual = runTestTool('/usr/bin/dpkg-deb', ['--field', path], { quiet: true }).trimEnd();
  const expected = [
    'Package: ' + testPackageName,
    'Version: ' + version,
    'Section: misc',
    'Priority: optional',
    'Architecture: amd64',
    'Maintainer: Symind test fixture',
    'Description: Disposable synthetic archive installer acceptance fixture',
    ' Not for deployment or use with personal study data.',
  ].join('\n');
  assert(actual === expected, 'Expected exactly the synthetic package control fields.');
}

async function assertExecutableHeader(path) {
  const handle = await open(path, 'r');
  try {
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    assert(bytesRead === header.length && header.subarray(0, 4).equals(elfMagic) &&
      header[4] === 2 && header[5] === 1 && header.readUInt16LE(18) === 62,
    'Expected a Linux x86-64 ELF payload, not a fake-executable plumbing fixture.');
  } finally { await handle.close(); }
}

async function payloadReceipt(root, version) {
  const install = join(root, debRelativeInstall);
  const entries = await Promise.all(applicationFiles.map(name => fingerprint(join(install, name))));
  await assertStagedAcceptance(install, version);
  assert(entries[0].bytes >= 16 * 1024 * 1024 && entries[1].bytes >= 4096,
    'Expected staged runtime payloads, not fake-executable plumbing fixtures.');
  for (const name of ['electron', 'chrome-sandbox']) await assertExecutableHeader(join(install, name));
  return entries;
}

async function assertMissing(path) {
  await assert.rejects(lstat(path), { code: 'ENOENT' });
}

async function verify() {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid || process.getuid() === 0) {
    throw new Error('Use a non-root account in an isolated Debian 13 amd64 test environment.');
  }
  const os = Object.fromEntries((await readFile('/etc/os-release', 'utf8')).split('\n')
    .filter(line => /^(ID|VERSION_ID|VERSION_CODENAME)=/u.test(line))
    .map(line => {
      const [key, value] = line.split('=');
      return [key, value.replace(/^["']|["']$/gu, '')];
    }));
  assert(os.ID === 'debian' && os.VERSION_ID === '13' && os.VERSION_CODENAME === 'trixie',
    'This acceptance lane is only for Debian 13 (trixie).');

  const [, , flag, first, firstSha, second, secondSha, ...extra] = process.argv;
  assert(flag === '--isolated-debian-namespace' && !extra.length && first && second && firstSha && secondSha,
    'Supply the isolation flag and two absolute synthetic DEB paths with their recorded SHA-256 values.');

  const cases = [first, second].map((path, i) => {
    const version = versions[i];
    const digest = i === 0 ? firstSha : secondSha;
    assert(isAbsolute(path) && basename(path) === testPackageName + '_' + version + '_amd64.deb' && shaSyntax.test(digest),
      'Expected the exact synthetic v1 and v2 amd64 package names with lowercase SHA-256 values.');
    return { path, version, digest };
  });
  assert.notEqual(firstSha, secondSha, 'The artifact versions must have distinct checksums.');

  const root = await realpath(await mkdtemp('/tmp/symind-debian-userland-'));
  try {
    await mkdir(join(root, 'home'), { mode: 0o700 });
    // The reviewed helper inherits its environment. Do not inherit tool/config
    // overrides, shell hooks, secret-bearing variables or custom search paths.
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: join(root, 'home'), TMPDIR: root, LC_ALL: 'C',
      DPKG_COLORS: 'never' });

    assert.equal(runTestTool('/usr/bin/dpkg', ['--print-architecture'], { quiet: true }).trim(), 'amd64');
    const dpkgVersion = runTestTool('/usr/bin/dpkg', ['--version'], { quiet: true }).split('\n')[0];
    assert.match(dpkgVersion, /^Debian .dpkg. package management program version /u);
    assert.equal(runTestTool('/usr/bin/unshare', ['--user', '--map-root-user', '/usr/bin/id', '-u'],
      { quiet: true, timeout: 5000 }).trim(), '0', 'The scoped mapped namespace must be available.');

    // Preflight *both* candidates before invoking dpkg against the isolated DB.
    const packages = [];
    for (const { path, version, digest } of cases) {
      const input = await fingerprint(path, maximumPackageBytes);
      assert.equal(input.sha256, digest, 'The source file does not match its expected SHA-256.');
      const copied = join(root, basename(path));
      await copyFile(path, copied, constants.COPYFILE_EXCL);
      assert.deepEqual(await fingerprint(copied, maximumPackageBytes), input, 'The private package copy differs.');
      assertExactControl(copied, version);

      // The audited payload has ordinary files and directories under the test
      // prefix only. Extraction into a separate scratch root does not run it.
      const unpacked = join(root, 'audited-' + version);
      await mkdir(unpacked, { mode: 0o700 });
      runTestTool('/usr/bin/dpkg-deb', ['--extract', copied, unpacked]);
      const payload = await payloadReceipt(unpacked, version);
      packages.push({ path, version, input, copied, payload });
      await rm(unpacked, { recursive: true });
    }

    const installRoot = join(root, 'dpkg-root');
    await prepareDpkgRoot(installRoot);
    const sibling = join(root, 'synthetic-sibling');
    const marker = 'Synthetic continuity marker, not application data.\n';
    await writeFile(sibling, marker, { flag: 'wx', mode: 0o600 });
    const markerHash = checksum(marker);
    for (const artifact of packages) {
      assert.deepEqual(await fingerprint(artifact.copied, maximumPackageBytes), artifact.input);
      dpkgInstall(installRoot, artifact.copied, 'namespace');
      dpkgVerify(installRoot, artifact.version);
      assert.deepEqual(await payloadReceipt(installRoot, artifact.version), artifact.payload);
      const helper = join(installRoot, debRelativeInstall, 'chrome-sandbox');
      const ownership = runTestTool('/usr/bin/unshare', ['--user', '--map-root-user', '/usr/bin/stat',
        '--format=%u:%g:%a', helper], { quiet: true }).trim();
      assert.equal(ownership, '0:0:4755', 'Expected root ownership and setuid metadata inside the namespace.');
      assert.equal((await fingerprint(sibling)).sha256, markerHash);
    }
    dpkgPurge(installRoot, 'namespace');
    await assertMissing(join(installRoot, debRelativeInstall));
    assert.equal((await fingerprint(sibling)).sha256, markerHash);
    for (const { path, input, copied } of packages) {
      assert.deepEqual(await fingerprint(path, maximumPackageBytes), input);
      assert.deepEqual(await fingerprint(copied, maximumPackageBytes), input);
    }

    for (const { path, version, input } of packages) {
      console.log('Synthetic Debian userland receipt: %s', JSON.stringify({
        distribution: 'debian-13', architecture: 'amd64', dpkgVersion, version, file: basename(path), ...input,
        testOnly: true, acceptance: 'mapped namespace install, upgrade, purge and payload integrity; no application launched',
      }));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await verify();
