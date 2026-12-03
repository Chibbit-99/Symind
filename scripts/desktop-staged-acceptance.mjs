import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { acceptanceExecutable, stageDesktopAcceptance } from './stage-desktop-acceptance.mjs';

const [, , first, second] = process.argv;
if (!first || !second || !isAbsolute(first) || !isAbsolute(second)) {
  throw new Error('Use two fresh absolute paths to verified, separately extracted Electron runtimes.');
}
const [firstRuntime, secondRuntime] = await Promise.all([realpath(first), realpath(second)]);
if (firstRuntime === secondRuntime) throw new Error('Acceptance versions require separate payloads.');

function launch(runtime, cwd, env) {
  return new Promise((done, fail) => {
    const child = spawn(acceptanceExecutable(runtime), [], {
      cwd, shell: false, stdio: ['ignore', 'inherit', 'inherit'], env,
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 45_000);
    child.once('error', () => {
      clearTimeout(timeout);
      fail(new Error('Could not launch the staged executable.'));
    });
    child.once('close', code => {
      clearTimeout(timeout);
      if (timedOut) fail(new Error('Staged executable timed out.'));
      else if (code !== 0) fail(new Error('Staged executable failed to exit successfully.'));
      else done();
    });
  });
}

const root = await mkdtemp(join(tmpdir(), 'symind-staged-acceptance-'));
const token = randomUUID();
try {
  await writeFile(join(root, '.symind-synthetic-acceptance'), token, { flag: 'wx', mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(electron_run_as_node|node_options)$/i.test(key)));
  Object.assign(env, { SYMIND_STAGED_ACCEPTANCE_ROOT: root, SYMIND_STAGED_ACCEPTANCE_TOKEN: token });
  for (const [runtime, version] of [[firstRuntime, '0.0.1'], [secondRuntime, '0.0.2']]) {
    const { runtimeBytes, payloadBytes } = await stageDesktopAcceptance(runtime, version);
    console.log(`Staged ${version}: ${runtimeBytes} extracted runtime bytes + ${payloadBytes} application bytes.`);
    await launch(runtime, root, env);
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
