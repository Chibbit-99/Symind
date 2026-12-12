# Desktop staged acceptance

This is a non-publishing Windows/Linux CI check of two executable layouts, not
the production runtime decision or an installer. It uses the existing
checksum-pinned development Electron runtime and the standard
`resources/app` layout. The app allowlist excludes Playwright, browser runner
data, cloud credentials, test databases and dependency trees. CI reports
uncompressed runtime bytes and archive-app bytes separately; they are not
download sizes or RAM measurements. No artifact is uploaded.

The test launches a v0.0.1 bundle and v0.0.2 bundle with separate executable
and Chromium profile directories. Both use the existing OS archive-path
resolver under one disposable, explicitly marked synthetic data root outside
the executable tree. The first process writes and backs up through the
sandboxed archive IPC; the second verifies the same note and search result
without reseeding, then restores and searches the recovery copy at a new path.
Both must close cleanly. The host injects synthetic file choices; it never
opens, reads or modifies a normal study archive.

With the exact runtime ZIP verified using the checksums in the README, extract
it twice into separate fresh directories. On Linux, Electron requires a working
Chromium sandbox and a display. For example, from the checkout:

```sh
xvfb-run -a node scripts/desktop-staged-acceptance.mjs /path/to/runtime-one /path/to/runtime-two
```

On Windows, run the equivalent Node command with two absolute Windows paths.
This writes only the two runtimes' previously nonexistent `resources/app`
directories and a temporary synthetic profile. Discard the extracted test
runtimes after the check; staging will not overwrite an existing app.

## Disposable installer acceptance in CI

After both staged launches, CI builds the same synthetic versions as installers
inside the runner's temporary storage. Nothing is uploaded or published. Both
tests install v0.0.1 then upgrade in place to v0.0.2, compare the installed
executable and manifest to the staged bytes, run the archive/backup/restore
scenario from the *installed* executable and uninstall. SHA-256 checks verify
uninstall leaves the original and restored synthetic databases unchanged.

- **Ubuntu hosted runner:** standard `dpkg-deb` creates amd64 DEBs. CI audits
  the archive for fixed payload paths, regular files and directories, and
  exactly one control file (no maintainer scripts). `dpkg` uses an explicit
  alternate installation root, database and log below the runner's temporary
  directory. The installed Chromium sandbox retains its root-owned setuid mode;
  the app launches as the normal runner user. Local Debian tests separately
  exercise package-manager upgrade/purge on a fake executable, optionally via
  `SYMIND_NAMESPACE_DPKG_UNIT=1 node --test test/desktop-test-package.test.ts`
  for a root-owned DEB in a mapped user namespace. This is not a full native
  Electron launch on Debian.
- **Windows hosted runner:** the Windows Server 2025 runner's installed Inno
  Setup 6 builds an unsigned current-user fixture. The test uses a unique
  synthetic installation identity, temp output and installation directory, no
  elevation, no post-install app launch by the installer, no normal Symind
  profile, and checks user-only registration then removal. Do not install it
  on your computer as a normal app.

These fixtures are not the production package format, runtime or dependency
decision. A [separate clean Debian 13 guest test](desktop-debian-package-acceptance.md#clean-debian-13-installed-launch-and-recovery)
verified sandboxed installed Electron launch and archive recovery with injected
file selection. Production Windows signing and desktop acceptance, production
Debian/Ubuntu dependencies and physical Debian desktop launches, a production
FUSE-mounted AppImage, real interactive OS dialogs, and durable local notes
remain open.


## Disposable AppImage acceptance in CI

The same staged archive fixtures are wrapped into two distinct x86-64 Type 2
AppImage filenames. The Linux job verifies the upstream AppImageTool 1.9.1 and
static Type 2 runtime 20251108 SHA-256 hashes. It passes the local runtime
explicitly with `--runtime-file`; the builder receives no CI token, upload,
release, signing, or update metadata. Output stays in the runner's temporary
storage. These are runner-owned CI payloads, not portable production packages.

The AppImages are always invoked with the runtime's actual
`--appimage-extract-and-run` switch. The test verifies the real filename, the
extracted execution context, the same disposable SQLite data across both
filenames, search, and independent backup recovery. Portable home/config
directories for each filename must not capture the archive. Before separately
trying normal execution, a small AppImage probes a usable `/dev/fuse` and a
read-only FUSE mount as the runner user. Absence/restriction is logged as
**mounted launch unavailable**, not a pass. When the probe works, both
AppImage versions must really have their AppDir mounted read-only with FUSE,
and they repeat the archive cycle in another disposable profile. Unexpected
probe or app failures are test failures.

Chromium's developer sandbox path from the exact pinned Electron build is used
only for this CI test: the executable must belong to the runner, no in-image
helper can override it, and the already verified out-of-mount helper must be
root-owned mode 4755. Neither Chromium sandbox flags nor any FUSE or AppArmor
settings are weakened. No package is installed, uploaded, or published.
Production sandbox provisioning and desktop acceptance remain separate.


## Native chooser acceptance

The hosted Ubuntu test opens the real Electron GTK **Save an unencrypted
Symind notes export** chooser in the staged executable. It does not substitute
a dialog response. On a private Xvfb display, the driver matches the chooser's
title and Electron process ID plus its transient parent before sending Escape.
The app verifies no export was created, opens a second visible chooser, then
the driver types a new fixed filename and activates Save. The app reads that
JSON, checks the exact made-up note, and confirms the original SQLite bytes
are unchanged. Unexpected chooser absence, focus or export outcomes fail CI.

This checks the GTK 3 / X11 fallback only, not an installed/physical desktop,
Windows, KDE or Wayland portals. SQLite recovery is tested separately below. The existing injected-path installer tests do not mark any
of those as complete. The AppImage test separately verified both non-root
read-only FUSE-mounted launches and extract-and-run for its two synthetic
versions on hosted Ubuntu; this is not production packaging acceptance.


### Manual Windows staged export chooser

Windows installer CI still proves installed execution and recovery using
synthetic picker paths; it does **not** verify an actual Windows file chooser.
Hosted Windows button automation was not sufficiently reliable, so the real
Windows export chooser is an **operator-run, unverified** gate. No default CI
step invokes it.

From an interactive Windows terminal with Node.js and the repository checked
out, supply the [official Electron 44.12.0 Windows x64 ZIP](https://github.com/electron/electron/releases/download/v44.12.0/electron-v44.12.0-win32-x64.zip)
on a local drive:

```powershell
node scripts/desktop-native-dialog-windows-manual.mjs C:\Downloads\electron-v44.12.0-win32-x64.zip
```

The script verifies the ZIP checksum, extracts only to temporary storage, and
runs a staged executable with a marked disposable SQLite archive and its own
profile paths. It does not install anything or open an existing study archive.

1. When the first real Windows Save chooser appears, click **Cancel**. The
   terminal must report a cancellation receipt: no JSON and unchanged SQLite.
2. When the second native chooser appears, use the prefilled disposable
   filename (also printed in the terminal) and click **Save**. Any other
   location or filename is rejected before storage. No outside folder picker,
   recovery source, or note editing is enabled in this harness.
3. Record the terminal's final **PASS** only if both receipts verify, including
   the exact synthetic note in the JSON, unchanged SQLite, and cleanup of the
   temporary fixture. A cancellation during step 2, wrong path, failed content
   verification or timeout is not a pass. Do not enter personal data.

A successful run verifies a staged Windows native **export** chooser, not
installed-app dialogs, native open/folder pickers, or production readiness.


### Ubuntu GTK backup folder chooser

A second private hosted Ubuntu/Xvfb scenario, separate from the export
chooser, exercises the real staged backup-folder dialog. The driver operates
only on the owned GtkDialog with the known title, Electron PID and native
transient parent. It cancels the first dialog and explicitly clicks the GTK
Open action on the second after entering the canonical synthetic destination.
The trusted host rejects other paths before opening a storage job. Cancellation
must leave the destination empty; acceptance must create exactly one new dated
folder with a SQLite copy containing the original note and working full-text
search, without changing the source bytes. The default Ubuntu export scenario
still runs on its own display. The SQLite recovery open/save pickers run separately below.


### Ubuntu GTK SQLite recovery

A third private hosted Ubuntu/Xvfb check uses the staged **Recover from SQLite
backup** button and its real native Open and Save dialogs. The driver matches
each visible chooser's exact title, Electron PID, and native transient parent
before entering the fixed, synthetic source or newly named destination. The
trusted host accepts only those canonical fixture paths, rejects other archive
actions in this test, and storage refuses to replace an existing file.

The current archive contains a different synthetic note from the source
backup. A successful run proves the destination was empty before recovery,
contains the exact source note with its revision and working full-text search,
does not contain the current archive's note, and leaves both original files
byte-for-byte unchanged. This is hosted staged GTK SQLite coverage only.
Windows file dialogs and installed desktop acceptance remain separate gates.

### Ubuntu GTK desktop notes JSON recovery

The [hosted Ubuntu native JSON check at `57e390d`](https://github.com/Chibbit-99/Symind/actions/runs/48756630484/job/149885631037)
observed the real parented GTK Open and Save dialogs in a second disposable
staged runtime. It verified cancellation at Open, cancellation at Save after
choosing a valid notes export, and a separate successful run recovering the
exact searchable note revision into a new SQLite file. Both source files
stayed unchanged. The entry also tests choosing a synthetic browser planner
copy: the desktop must show the invalid-export receipt, never open Save, and
leave the archive and destination alone.

This is staged GTK/Xvfb coverage. Windows native dialogs, KDE or Wayland
portals, and hands-on installed product acceptance remain unverified here.
