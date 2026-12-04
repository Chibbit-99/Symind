// A packaged host should expose only a command-based bridge, scoped to the
// trusted archive renderer. This page sends no paths and opens no network routes.
(() => {
  const bridge = globalThis.symindArchive;
  if (typeof bridge?.run !== 'function') return;

  const status = document.querySelector('#archive-status');
  const buttons = [...document.querySelectorAll('button[data-command]')];
  const labels = new Map([
    ['backup', { working: 'Backing up the archive…', done: 'Archive backup saved.' }],
    ['export', { working: 'Exporting notes…', done: 'Notes export saved.' }],
    ['verify-backup', { working: 'Select a closed, separate SQLite backup to check…', verification: true }],
    ['restore-sqlite', { working: 'Recovering notes…', recovery: true }],
    ['restore-json', { working: 'Recovering notes…', recovery: true }],
  ]);

  const unavailable = 'The archive operation did not finish. If a file is in use, close it or choose a different private location and try again.';
  const unreadableBackup = 'Could not verify a detached Symind SQLite backup. Choose a closed copy separate from the current archive. No files were changed.';
  const outcome = (result, label) => {
    switch (result?.status) {
      case 'cancelled': return 'Cancelled. No changes were made.';
      case 'destination_exists': return 'That file or folder already exists. Choose a new destination. Nothing was replaced.';
      case 'invalid_export': return 'Choose a valid Symind notes JSON export of at most 16 MiB. No new archive was created.';
      case 'source_changed': return 'The selected JSON changed or could not be read again. Choose it again. No new archive was created.';
      case 'busy': return 'Another archive operation is already running.';
      case 'unsupported': return label.verification ? 'Backup checking is only available in the trial desktop preview.' : unavailable;
      case 'complete': {
        if (!label.verification && !label.recovery) return label.done;
        const { count } = result;
        if (!Number.isSafeInteger(count) || count < 0) return label.verification ? unreadableBackup : unavailable;
        if (label.verification) {
          return `Detached backup is readable: ${count} ${count === 1 ? 'note' : 'notes'}. No files were changed. This does not confirm its origin or test search or recovery.`;
        }
        return `Recovered ${count} ${count === 1 ? 'note' : 'notes'} to a separate archive. Your current archive is unchanged.`;
      }
      default: return label.verification ? unreadableBackup : unavailable;
    }
  };

  let working = false;
  const setWorking = value => {
    working = value;
    for (const button of buttons) {
      if (value) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    }
  };

  for (const button of buttons) {
    const { command } = button.dataset;
    const label = labels.get(command);
    if (!label) continue;
    button.disabled = false;
    button.addEventListener('click', async () => {
      if (working) return;
      setWorking(true);
      status.textContent = label.working;
      try {
        status.textContent = outcome(await bridge.run(command), label);
      } catch {
        status.textContent = label.verification ? unreadableBackup : unavailable;
      } finally {
        setWorking(false);
      }
    });
  }
  status.textContent = 'Ready. Choose an archive operation.';
})();
