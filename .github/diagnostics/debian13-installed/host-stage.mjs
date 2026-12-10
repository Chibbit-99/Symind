import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoSha = '70637ae4dbbf845c7d0f009009509cb2346bc099';
const electronSha = '7ce1ba9002735ab63b0de94c176a269c3a95b97e5169e6a4d1867f2105ac21a3';
const pkg = 'symind-synthetic-acceptance';
const [repo, zip, payload, ...extra] = process.argv.slice(2);
assert(!extra.length && [repo, zip, payload].every(path => path && isAbsolute(path)));
assert.equal(await realpath(repo), repo);
assert.equal(await realpath(zip), zip);
assert.equal(await realpath(payload), payload);
assert.equal(spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).stdout.trim(), repoSha);
assert.equal(spawnSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=no'], {
  encoding: 'utf8', timeout: 5000,
}).stdout.trim(), '');
assert((await lstat(zip)).isFile());
assert.equal((await lstat(zip)).size, 123_515_435);

async function digest(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
assert.equal(await digest(zip), electronSha);
const importLocal = path => import(pathToFileURL(join(repo, path)).href);
const { stageDesktopAcceptance, acceptancePayloadReceipt } = await importLocal('scripts/stage-desktop-acceptance.mjs');
const { buildDebTestPackage, auditDebTestPackage } = await importLocal('scripts/desktop-test-package.mjs');

const work = await mkdtemp(join(dirname(payload), 'symind-host-stage-'));
try {
  let expectedTree;
  for (const version of ['0.0.1', '0.0.2']) {
    const runtime = join(work, 'electron-' + version);
    await mkdir(runtime);
    const unzip = spawnSync('unzip', ['-q', zip, '-d', runtime], { timeout: 90_000, stdio: 'inherit' });
    assert.equal(unzip.status, 0);
    const { payloadBytes } = await stageDesktopAcceptance(runtime, version);
    const rows = await acceptancePayloadReceipt(runtime);
    assert.equal(rows.length, 20);
    assert.equal(payloadBytes, 119_952);
    const paths = rows.map(row => row.name);
    assert(paths.every(path => typeof path === 'string' && /^[a-zA-Z0-9._/-]+$/.test(path)));
    const folders = [...new Set(paths.map(dirname).filter(path => path !== '.'))];
    const tree = [...paths.map(path => 'f ' + path), ...folders.map(path => 'd ' + path)].sort().join('\n') + '\n';
    if (expectedTree === undefined) {
      expectedTree = tree;
      await writeFile(join(payload, 'app-tree.txt'), tree, { flag: 'wx', mode: 0o644 });
    } else assert.equal(tree, expectedTree);
    const installedChecks = ['electron', 'chrome-sandbox', ...paths.map(path => 'resources/app/' + path)];
    const sums = [];
    for (const path of installedChecks) sums.push(`${await digest(join(runtime, path))}  ${path}`);
    await writeFile(join(payload, 'installed-' + version + '.sha256'), sums.join('\n') + '\n', { flag: 'wx', mode: 0o644 });
    const name = `${pkg}_${version}_amd64.deb`;
    const deb = await buildDebTestPackage(runtime, version, work);
    assert.equal(deb, join(work, name));
    auditDebTestPackage(deb);
    const target = join(payload, name);
    await rename(deb, target);
    console.log('SYMIND_DEBIAN host-package PASS', JSON.stringify({ version, bytes: (await lstat(target)).size, sha256: await digest(target) }));
  }
} finally { await rm(work, { recursive: true, force: true }); }
