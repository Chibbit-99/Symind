# Symind

A private, self-hosted study agent for any subject. See [PLAN.md](PLAN.md) and [TODO.md](TODO.md).

## Development

Requires Node.js 24 and npm. For a local-only run:

```sh
npm ci
npm run check
npm run db:local
npm run dev
```

Open http://127.0.0.1:8787 for the static shell, or request
`http://127.0.0.1:8787/api/health` for the Worker health endpoint. The local
D1 store is disposable; no Cloudflare account or real student data is needed
for the tests. Fixtures in `test/fixtures` are synthetic.

This checkout does not deploy anything. Its Wrangler configuration uses a
placeholder local database ID and disables public Worker and preview URLs.
The always-on calendar pilot and student connections are not available yet.
Do not supply real student data or production credentials. Provisioning,
remote settings, and deployment will be separate owner-approved steps.
See the [owner Worker runbook](docs/engineering/owner-worker-runbook.md) for
first install, update, and recovery checkpoints.

### Verify browser-managed installation locally

This installs the web app through a browser, not the separate Windows or
Linux desktop companion. The web manifest and a browser's installability
report do not prove an installation or a standalone launch.

1. Start the local Worker as above. In a new, disposable browser profile on a
   test desktop without an existing Symind install, open
   `http://127.0.0.1:8787/` in a normal tab. Keep that origin throughout.
   Stay signed out. No credentials, production deployment, or real study
   data are needed.
   If developer tools are available, record that the normal tab returns
   `false` for `matchMedia('(display-mode: standalone)').matches`.
2. Use the browser's install control **if offered** and confirm the install.
   Record the browser and OS versions, tested commit or bundle digest, and
   whether the OS app list or launcher now lists Symind. If the control or
   launcher entry is missing, record that separately; do not substitute a
   bookmark, a browser app-list launch, or an app-mode command-line flag
   for OS launcher evidence.
3. Close Symind and the browser windows for that profile. While the local
   Worker is still running, launch Symind from its OS entry. Verify that it
   opens the loopback home page in its own window, not in a browser tab.
   If developer tools are available, verify the same standalone query now
   returns `true`.
4. After that successful online visit, stop the local Worker and reload
   the installed app. Record whether it shows the public offline shell,
   with no private planner view. Report this separately from install and
   relaunch. Uninstall only the test app and discard the disposable profile
   afterward.

Record each browser/OS combination separately, with passes, failures, or
not run for install, OS entry, relaunch, and offline reload. This is a test
procedure, not a list of verified platforms.

### Try owner sign-in locally

Copy `.dev.vars.example` to `.dev.vars`, then generate your own random
access token with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Put that value in `OWNER_ACCESS_TOKEN`, keep it in your password manager, and
restart the local Worker. Do not send it in chat, commit it, or re-use a password.
Open the local web app and sign in. Sessions expire after 12 hours.
**Sign out** locks this tab and clears its private display immediately, but
only a successful response confirms server sign-out. If sign-out cannot be
confirmed, the tab stays locked. Retry sign-out; reloading or using another
tab may still show signed-in data. Rotating the owner token invalidates
previous sessions. Plain HTTP sign-in is limited to explicitly enabled
loopback development; use HTTPS for a future remote setup. No student
connections or schedules are active at this stage.

### Preview a calendar export

Sign in locally and choose a synthetic `.ics` file under **Calendar files**.
The preview reads at most 256 KiB and 250 event/task components in the browser.
It does not save automatically or upload anything. Choose **Save calendar on
this browser** to keep one normalized copy and its import time in this
browser profile. A new import may explicitly replace it; **Remove saved
calendar** deletes the copy. Signing out hides it without deleting it.
This copy is not backed up or synced. Source links are never fetched unless
you open them. File imports do not subscribe to a feed or schedule a goal.

The initial [iCalendar](https://www.rfc-editor.org/rfc/rfc5545.html) subset keeps
all-day dates, floating local times, UTC instants, and explicit IANA time zones.
It skips recurrence, custom time-zone rules, unsupported entries and invalid or
nonexistent dates rather than guessing. If a clock repeats an hour, it uses the
earlier occurrence. A school export can be previewed as events without assuming
that every event is a deadline.

### Manual deadlines

Use **Today and upcoming** after local owner sign-in. Add a title, date, and
optional subject; mark the draft done, reopen it, snooze it until tomorrow, or
remove it. Dates use the device calendar and snoozing does not send a reminder.

The list is limited to 200 drafts and stored in IndexedDB for this browser
profile and site address. Signing out hides drafts but does not erase them.
Clearing browser site data removes them. Use a private browser profile
rather than a shared profile. Nothing in this list is sent to the Worker or
D1, and no desktop SQLite archive or cross-device sync is available yet.

### Copy or move your saved manual planner

Before switching browser profiles or site addresses, open **Copy saved manual
planner data**, choose **Prepare local copy**, then **Download prepared JSON
copy**. Keep that file private: it contains saved deadlines, study blocks and
preferred hours in plain text. It leaves out unsaved inputs, calendar files,
connected sources and the desktop archive.

In the destination profile or site, use **Restore into a fresh browser
planner** with the original, unedited file. Restore does not upload, merge
or overwrite anything. It refuses if the destination already has manual
planner data, even an empty saved list. If you included subject names, the
destination also needs an empty subject shelf.

### Configure the Canvas pilot

The private feed settings currently save and disconnect a URL; they do not
fetch a calendar or enable automatic goals. In the local `.dev.vars`, set
`CANVAS_ORIGIN` to the exact HTTPS origin of one hosted Canvas school
(`https://your-school.instructure.com`, no trailing slash) and set
`CONNECTOR_ENCRYPTION_KEY` to an independent 32-byte base64url secret. Generate
it the same way as the owner token, but run the generator again and never reuse
the owner token. Re-apply local migrations and restart the Worker. Use a
synthetic URL during development, not a live student subscription.

The accepted URL is the school's HTTPS `/feeds/calendars/<private-code>.ics`
link. Custom domains are not enabled for this pilot. Status responses never
return the link. Symind stores it encrypted in D1; signing out does not
disconnect it. **Disconnect Canvas** clears the saved credential. If the
encryption key or allowed origin changes, re-enter the link for the new
configuration or disconnect it. Keep the private link and the key out of
source code, logs, and shared screenshots.

## Scheduler pilot wiring

The default development config does not bind a Workflow or install a Cron
trigger. `wrangler.pilot.example.jsonc` is a disabled template with a placeholder
D1 ID, no Cron triggers, no credentials, and public/preview Worker URLs off.
A binding alone cannot run calendar sync: server-side dispatch and the workflow
both require `CANVAS_SCHEDULE_ENABLED=1`, and Cron accepts only `*/15 * * * *`.
The signed-in owner must also arm a weekday goal for an approved calendar.
The owner-run synthetic deployment procedure and quota verification are
separate checklist items, not enabled by this example. Do not use the local
fixture configuration on a Cloudflare account.

## Canvas notices

The first successful sync establishes a baseline; it does not flood the Inbox.
The scheduled check can flag moved deadlines, a due date passing (not an
indication of whether it was submitted), and near-term deadlines newly seen
in the approved feed. The latter uses up to 192 recently observed assignment
IDs, including IDs outside Today, so an assignment merely entering Today is
not called new. A return after an ID falls out of that bounded history may be
reported as newly seen. Failed checks never replace that history, and
disconnecting the feed clears it without deleting existing Inbox notices.

If scheduled work was missed, Symind takes one fresh snapshot on recovery
rather than replaying every missed weekday. A stuck dispatch has an hour
from its first attempt to reach the Workflow; after that, an unclaimed or
expired occurrence is marked failed and the next weekday remains scheduled.
A running check with a live lease is not interrupted by that timeout.

### Local companion storage foundation

The Node-only module `apps/desktop/src/study-store.mjs` opens a versioned SQLite
database at an explicit absolute path. It is not wired into the web app,
Worker, or an installer. It supports local note writes and full-text search.
Run the synthetic checks with `node --test test/study-store.test.ts`.
An eventual companion must put the database in a private per-user local folder,
not a repository or synced folder. At-rest protection depends on the operating
system; the database and its backups are not encrypted by this module.
The internal `backupToNewFolder` method creates and checks a compact SQLite
copy in a new folder without replacing existing files. Do not copy the live
database file for backup. The internal portable notes export includes only
notes and their IDs, timestamps, and revisions, at up to 5,000 notes or 16 MiB.
It restores into an empty local study archive, never merges or overwrites an
existing library, and rebuilds search. JSON exports are not encrypted. The app
has an internal `restoreBackupIntoEmptyArchive` method for a Symind SQLite
backup that exceeds the JSON limit. It reads the backup, copies validated notes
into an empty archive and rebuilds search without replacing a current library.
Backup, export and restore are not yet exposed in the desktop UI. Use synthetic
data until those controls ship.

For a synthetic archive, run `node scripts/study-archive.mjs --help` for the
local backup, export, and restore commands. Supply explicit absolute paths in
private directories. Backup takes a path to a new folder; export and recovery
take paths to new files. The CLI does not overwrite existing data or print
note contents. The main archive remains local and no service is contacted.

Run `node scripts/study-archive.mjs path` to print the proposed desktop archive
path without creating a file. On Windows this uses per-user Local AppData; on
Linux it uses an absolute XDG data directory or the account’s `.local/share`.
Normal archives do not follow AppImage portable sidecars or the mounted payload.
This path behavior is tested with synthetic launch environments. Installer
upgrades and mounted AppImage launches are still separate acceptance tests.

Local note search uses the word index by default. A single Japanese term of
2–40 characters, such as `ねこ` or `日本語`, can also match literally inside a
sentence. This mode scans local notes and returns at most 30 results; it does
not do transliteration or kana conversion. For a synthetic timing sample, run
`node scripts/bench-study-search.mjs`. No note content leaves the device.

The desktop host can reuse the archive file operations without a shell
command. Its action interface accepts an operation name, obtains paths from
trusted file pickers, and returns only status and recovered note counts to
the interface. The archive renderer is not yet connected to a native host.

The offline archive panel at `apps/desktop/renderer/archive.html` starts with
its buttons disabled. A trusted desktop host can enable backup, export and
two recovery actions by exposing only `symindArchive.run(command)` to this
bundled page. This renderer sends no file paths or network requests. It is
not included in the hosted web app. A native window and its IPC and platform
file dialogs still need to be wired and verified.

Use `node --test test/archive-renderer.test.ts` for renderer state tests.
`node scripts/desktop-archive-browser-smoke.mjs` uses Chrome, intercepts
only the bundled panel assets in memory, and drives synthetic file selections
against temporary SQLite archives. To use an installed Chromium executable,
set `SYMIND_TEST_CHROMIUM` to its path. The test-only bridge is never part of
the bundled renderer and does not start a server.

The host guard in `apps/desktop/src/archive-host.mjs` accepts only one
allowlisted command from the top-level bundled `symind://desktop/archive.html`
document. A packaged shell must supply the sender and navigation identities
from native IPC metadata, not from the command payload, and dispose the
binding on navigation, reload, or close. It checks that the panel is still
active after dialog choices and before writing; already-dispatched operations
can finish safely without reporting results to a revoked document. Archive
file operations run off the UI event loop in a local Node worker thread.
This is not a process sandbox or a packaged native integration. No listener
or HTTP archive API is created. `node --test test/archive-host.test.ts`
exercises the guard and real local SQLite operations with synthetic dialogs.

For the native shell, pass `createNativeArchiveDialogs()` from
`apps/desktop/src/archive-native-dialogs.mjs` as the host guard's trusted
`dialogs` argument. The adapter uses
[Windows PowerShell 5.1](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_powershell_exe?view=powershell-5.1)
and Windows Forms, or the Linux system [Zenity](https://manpages.debian.org/trixie/zenity/zenity.1.en.html)
file chooser at `/usr/bin/zenity`. On Windows, dialogs start in known Local
AppData, not Documents or Desktop. The platform helper gets a restricted
environment and a 15-minute selection timeout. Neither helper writes files;
the separate local archive worker still rejects existing destinations.

No additional npm dependency, browser runtime, or system package is
downloaded or installed by these adapters. A Linux package using this
interim adapter would need the user or package manager to provide Zenity.
Use `node --test test/archive-native-dialogs.test.ts` for the contract and real
synthetic SQLite operation tests. The Windows test parses the dialog script
and loads the platform assembly without opening a window. A packaged native
window, platform-owned modal behavior and interactive chooser smoke tests on
Windows, Debian and Ubuntu are still pending.

### Development-only native archive preview

The preview can create, list, search and edit made-up study notes without a network
connection. Trial notes use a disposable database; do not enter private notes.
The preview does not install a desktop app or open an existing personal archive.

This removable Electron spike exercises the bundled archive panel in a real
window; it is not the companion's production runtime or the optional
Playwright mini-browser. Normal `npm ci` and web builds do not install
Electron. Download and extract the official
[Electron 44.12.0](https://github.com/electron/electron/releases/tag/v44.12.0)
archive on your own desktop, and compare the ZIP to its published
`SHASUMS256.txt` before using it. The x64 archive digests are:

| Runtime | SHA-256 |
| --- | --- |
| Linux x64 | `7ce1ba9002735ab63b0de94c176a269c3a95b97e5169e6a4d1867f2105ac21a3` |
| Windows x64 | `33a8872e1b50a4e82ed68f7d248bd2f42f5d0eb57b4cd345bead1953d59c3191` |

From the repository, run `/path/to/electron apps/desktop/dev/archive-preview.mjs`
(or the extracted `electron.exe` on Windows). The preview creates only a
disposable synthetic study archive and uses Electron's parent-window file
dialogs, separate from the previously tested PowerShell and Zenity adapter.
The dialog choices and SQLite work stay in the trusted host. Nothing is
uploaded or served on a port. Preview backups or exports you explicitly
save outside the disposable profile remain on the device.

Use `node --test test/archive-window-policy.test.ts` for local protocol and
frame checks. To exercise a real window with synthetic file selections and
SQLite, run the same verified executable with
`scripts/desktop-archive-electron-smoke.mjs` (Linux needs a display, such as
Xvfb, and a working Chromium sandbox). The separate, path-filtered desktop
development workflow verifies the external binary before its smoke. The
smoke does not open interactive file dialogs. Product shell selection,
installer tests and interactive native-dialog acceptance are still pending.
