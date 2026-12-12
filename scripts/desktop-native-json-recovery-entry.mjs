// Opt-in synthetic fixture. Only the guarded native launcher stages this into
// a second, disposable runtime's dev/ directory. Never ship it with the app.
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { app, dialog } from 'electron';
import { openArchiveWindow } from './archive-window.mjs';
import { disposableExportSelection } from './archive-window-policy.mjs';
import { desktopArchivePath } from '../src/archive-path.mjs';
import { openStudyStore } from '../src/study-store.mjs';

app.on('window-all-closed', () => {});
let phase = 'validating the disposable GTK JSON fixture';
const watchdog = setTimeout(() => fail('timed out'), 30_000);
function fail(outcome) {
  console.error(`Native GTK JSON recovery ${outcome} while ${phase}.`);
  clearTimeout(watchdog);
  app.exit(1);
}

async function exercise() {
  const { SYMIND_STAGED_ACCEPTANCE_ROOT: root, SYMIND_STAGED_ACCEPTANCE_TOKEN: token } = process.env;
  assert(process.platform === 'linux' && process.getuid() > 0 && process.env.SYMIND_NATIVE_DIALOG_MODE === 'gtk-restore-json');
  assert(root && isAbsolute(root) && basename(root).startsWith('symind-staged-acceptance-') &&
    token && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(token));
  assert.equal(process.cwd(), root);
  assert.equal(await realpath(root), root);
  const privateRoot = await lstat(root);
  assert(privateRoot.isDirectory() && privateRoot.uid === process.getuid() && (privateRoot.mode & 0o077) === 0);
  const marker = join(root, '.symind-synthetic-acceptance');
  assert((await lstat(marker)).isFile() && await readFile(marker, 'utf8') === token);
  assert.equal(relative(process.resourcesPath, app.getAppPath()), 'app');
  assert.equal(app.getVersion(), '0.0.1');
  const profile = join(root, 'chromium-0.0.1');
  await mkdir(profile, { mode: 0o700 });
  app.setPath('userData', profile);
  app.commandLine.appendSwitch('xdg-portal-required-version', '999');
  app.commandLine.appendSwitch('gtk-version', '3');

  const fixture = join(root, 'recovery-fixtures');
  const source = join(fixture, 'synthetic-notes.json');
  const plannerCopy = join(fixture, 'synthetic-planner.json');
  const destination = join(fixture, 'recovered', 'native-recovered.sqlite');
  const currentPath = desktopArchivePath({ env: { XDG_DATA_HOME: join(root, 'data') } });
  await mkdir(dirname(currentPath), { recursive: true, mode: 0o700 });
  assert.equal(await realpath(dirname(currentPath)), join(root, 'data', 'symind'));
  await mkdir(fixture, { mode: 0o700 });
  await mkdir(dirname(destination), { mode: 0o700 });
  const plannerBytes = JSON.stringify({ kind: 'symind-manual-planner-copy', version: 1,
    deadlines: [{ id: 'synthetic-deadline', title: 'Synthetic browser-only deadline', subject: 'General',
      dueDate: '2027-03-10', completed: false, snoozedUntil: null }], studyBlocks: [], preferredStudyHours: null,
  }, null, 2) + '\n';
  await writeFile(plannerCopy, plannerBytes, { flag: 'wx', mode: 0o600 });
  await writeFile(currentPath, '', { flag: 'wx', mode: 0o600 });
  const current = openStudyStore(currentPath);
  let unrelated;
  try { unrelated = current.create({ title: 'Synthetic geology note', body: 'Synthetic metamorphic rocks.' }); }
  finally { current.close(); }
  const producer = openStudyStore(join(fixture, 'origin.sqlite'));
  let expected;
  try {
    const note = producer.create({ title: 'Synthetic physics recovery note', body: 'Initial fixture.' });
    expected = producer.update(note.id, note.revision, { title: note.title, body: 'The recovered pendulum study note.' });
    assert(expected);
    await writeFile(source, producer.exportNotes(), { flag: 'wx', mode: 0o600 });
  } finally { producer.close(); }
  const original = await readFile(currentPath);
  const portable = await readFile(source);

  // Test-only chooser adapter. The staged archive window still owns the
  // sandbox, bundled renderer, native sender validation, IPC and storage worker.
  let owner;
  let choosingPlannerCopy = false;
  const pickerOutcomes = [];
  const live = () => {
    assert(owner && !owner.isDestroyed());
    return owner;
  };
  const preview = await openArchiveWindow({ archivePath: currentPath, dialogs: {
    async selectFolder() { throw new Error('This fixture only recovers a JSON export.'); },
    async openFile({ title, extensions }) {
      assert.equal(title, 'Open a Symind notes export');
      assert.deepEqual(extensions, ['json']);
      const { canceled, filePaths } = await dialog.showOpenDialog(live(), {
        title, defaultPath: dirname(source), filters: [{ name: 'Symind files', extensions }],
        properties: ['openFile', 'dontAddToRecent'],
      });
      live();
      if (canceled) {
        pickerOutcomes.push('open-cancelled');
        return null;
      }
      assert.equal(filePaths.length, 1);
      const picked = await disposableExportSelection(choosingPlannerCopy ? plannerCopy : source, filePaths[0]);
      assert((await lstat(picked)).isFile() && await realpath(picked) === picked);
      pickerOutcomes.push(choosingPlannerCopy ? 'open-planner-copy' : 'open-selected');
      return picked;
    },
    async saveFile({ title, detail, suggestedName, extensions }) {
      assert.equal(choosingPlannerCopy, false, 'A browser planner copy must never open the desktop Save dialog.');
      assert.equal(title, 'Save the recovered notes to a new Symind archive');
      assert.deepEqual(extensions, ['sqlite', 'sqlite3', 'db']);
      assert.deepEqual(await readdir(dirname(destination)), []);
      const { canceled, filePath } = await dialog.showSaveDialog(live(), {
        title, message: detail, defaultPath: join(dirname(destination), suggestedName),
        filters: [{ name: 'Symind files', extensions }], properties: ['dontAddToRecent'],
      });
      live();
      if (canceled) {
        pickerOutcomes.push('save-cancelled');
        return null;
      }
      const picked = await disposableExportSelection(destination, filePath);
      pickerOutcomes.push('save-selected');
      return picked;
    },
  } });
  try {
    owner = preview.window;
    const native = owner.getNativeWindowHandle();
    assert(native.length === 4 || native.length === 8);
    const parent = native.readUInt32LE(0);
    assert(parent > 0 && (native.length === 4 || native.readUInt32LE(4) === 0));
    const run = async (marker, status) => {
      await writeFile(join(root, marker), String(parent), { flag: 'wx', mode: 0o600 });
      const started = await owner.webContents.executeJavaScript(`
        (() => {
          const button = document.querySelector('[data-command=restore-json]');
          if (button.disabled || button.hasAttribute('aria-disabled')) throw new Error('Recovery is not ready.');
          button.click();
          return document.querySelector('#archive-status').textContent;
        })()
      `);
      assert.equal(started, 'Recovering notes…');
      for (let i = 0; i < 200; i++) {
        const current = await owner.webContents.executeJavaScript("document.querySelector('#archive-status').textContent");
        if (current === status) return;
        if (!current.startsWith('Recovering')) throw new Error('Unexpected native recovery status.');
        await wait(100);
      }
      throw new Error('Native recovery did not complete.');
    };
    phase = 'cancelling the parented native JSON Open dialog';
    await run('gtk-cancel-ready', 'Cancelled. No changes were made.');
    assert.deepEqual(pickerOutcomes, ['open-cancelled']);
    assert.deepEqual(await readdir(dirname(destination)), []);
    assert.deepEqual(await readFile(currentPath), original);
    assert.deepEqual(await readFile(source), portable);
    console.log('Real GTK JSON source chooser cancelled without changing either input or writing recovery output.');
    phase = 'rejecting a genuine browser planner copy selected in native GTK Open';
    choosingPlannerCopy = true;
    await run('gtk-wrong-format-ready', 'Choose a valid Symind notes JSON export of at most 16 MiB. No new archive was created.');
    choosingPlannerCopy = false;
    assert.deepEqual(pickerOutcomes, ['open-cancelled', 'open-planner-copy']);
    assert.deepEqual(await readdir(dirname(destination)), []);
    assert.deepEqual(await readFile(currentPath), original);
    assert.deepEqual(await readFile(source), portable);
    assert.equal(await readFile(plannerCopy, 'utf8'), plannerBytes);
    console.log('Real GTK Open rejected the browser planner copy without launching Save or changing any archive.');
    phase = 'opening the exact JSON and cancelling the parented native Save dialog';
    await run('gtk-cancel-save-ready', 'Cancelled. No changes were made.');
    assert.deepEqual(pickerOutcomes, ['open-cancelled', 'open-planner-copy', 'open-selected', 'save-cancelled']);
    assert.deepEqual(await readdir(dirname(destination)), []);
    assert.deepEqual(await readFile(currentPath), original);
    assert.deepEqual(await readFile(source), portable);
    console.log('Real GTK JSON destination chooser cancelled after selecting a valid source; no output or input changes.');
    phase = 'opening the exact JSON again and saving an exclusive new SQLite archive';
    await run('gtk-open-ready', 'Recovered 1 note to a separate archive. Your current archive is unchanged.');
    assert.deepEqual(pickerOutcomes, ['open-cancelled', 'open-planner-copy', 'open-selected', 'save-cancelled', 'open-selected', 'save-selected']);
    assert.deepEqual(await readdir(dirname(destination)), [basename(destination)]);
    assert((await lstat(destination)).isFile() && await realpath(destination) === destination);
    const restored = openStudyStore(destination, { readOnly: true });
    try {
      assert.deepEqual(restored.read(expected.id), expected);
      assert.deepEqual(restored.search('pendulum').map(note => note.id), [expected.id]);
      assert.equal(restored.read(unrelated.id), null);
      assert.deepEqual(restored.search('metamorphic'), []);
    } finally { restored.close(); }
    assert.deepEqual(await readFile(currentPath), original);
    assert.deepEqual(await readFile(source), portable);
    assert.equal(await readFile(plannerCopy, 'utf8'), plannerBytes);
    console.log('Real GTK JSON Open and Save recovered an exact searchable revision into a new archive; both inputs stayed unchanged.');
  } finally { await preview.close(); }
}

void exercise().then(() => {
  clearTimeout(watchdog);
  app.exit(0);
}, () => fail('failed'));
