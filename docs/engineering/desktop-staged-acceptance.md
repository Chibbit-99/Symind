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
decision. Still open: production Windows signing and desktop acceptance,
production Debian/Ubuntu dependencies and actual Debian desktop launches,
a production FUSE-mounted AppImage, real interactive OS dialogs, and durable
local notes.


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
Windows, KDE, Wayland portals, or the native open and folder pickers used by
backup/recovery. The existing injected-path installer tests do not mark any
of those as complete. The AppImage test separately verified both non-root
read-only FUSE-mounted launches and extract-and-run for its two synthetic
versions on hosted Ubuntu; this is not production packaging acceptance.


### Windows staged export chooser

The Windows Server 2025 hosted runner probes its non-service interactive
desktop and built-in Windows PowerShell 5.1 UI Automation provider before the
test starts. If those capabilities are unavailable the job explicitly records
**Windows native chooser unproven**; functioning Windows installer and
injected-path checks do not substitute for it. If the probe succeeds, failure
to see or operate the real dialog fails CI.

The driver matches the visible Win32 common Save dialog by its title, exact
launched process ID and HWND owner before inspecting its UI Automation tree.
It invokes the scoped Cancel control, then opens a new dialog and sets and
verifies the disposable filename via `ValuePattern` before invoking the
scoped Save control. There is no global keyboard or pointer input. The staged
app verifies cancellation, the exact synthetic JSON note, and unchanged
original SQLite bytes. This is not a Windows installer or physical desktop
chooser acceptance test.

A developer checking Windows interactively can use the checksum-verified
preview command from the README on a signed-in desktop. Use only the built-in
synthetic note and an empty private temporary folder. Open Export notes,
choose Cancel and confirm no JSON was written, then reopen it, save a new
filename explicitly and inspect the JSON for the made-up note. Delete the
temporary export afterward. This is a manual preview fallback, not an
installed-app certification.
