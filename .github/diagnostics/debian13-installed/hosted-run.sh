#!/bin/bash
# Non-publishing one-shot diagnostic. No host package installation or privilege.
set -euo pipefail
umask 077
export LC_ALL=C
stage=host-identity
root=
observer=
trap 'exit 124' TERM INT
trap 'rc=$?; if [[ $rc != 0 ]]; then printf "SYMIND_DEBIAN wrapper FAIL %s rc=%s\n" "$stage" "$rc"; fi; if [[ -n "$observer" ]]; then kill "$observer" 2>/dev/null || true; wait "$observer" 2>/dev/null || true; fi; if [[ -n "$root" ]]; then rm -rf -- "$root"; fi' EXIT
[[ $# == 1 && $(id -u) != 0 && $(uname -m) == x86_64 &&
   "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ $(. /etc/os-release; printf '%s:%s' "$ID" "$VERSION_CODENAME") == ubuntu:noble ]]
[[ "$(node --version)" == v24.* && -n "${RUNNER_TEMP:-}" ]]
repo=$(realpath "$1")
tools=$(dirname "$(realpath "$0")")
[[ "$(git -C "$repo" rev-parse HEAD)" == 70637ae4dbbf845c7d0f009009509cb2346bc099 ]]
for utility in git unzip node gpg sha256sum sha512sum dpkg-deb timeout ldd awk blkid cmp realpath; do command -v "$utility" >/dev/null; done
root=$(mktemp -d "$(realpath "$RUNNER_TEMP")/symind-debian-tcg.XXXXXXXX")
[[ "$root" =~ ^/[A-Za-z0-9_./-]+$ ]]
mkdir "$root"/{payload,qemu}
# Inputs: exact independently reviewed private scripts, not repo/CI outputs.
printf '%s  %s\n' \
  e53cc1995336cfbc445f3939a5f834128ca3d5c198f0c72953507855d62639a4 "$tools/guest.sh" \
  5c917fa241a1f217c30f35071102e4bd353f968e02d40ddfc28681d80fbd337a "$tools/host-stage.mjs" \
  87cdc1f5cc4616a312b314658e54f9e90a8efd43543688ed3d9700a21bb1b179 "$tools/signed-apt.sh" \
  be253a963df4cc4a46d267177e5a4362f61fb451092f4b5e3c54eecfabc77c73 "$tools/vga-observe.py" |
  sha256sum --check --strict --status
bash -n "$tools/signed-apt.sh"
[[ -x /usr/bin/python3 ]]
export SYMIND_VGA_OCR="${SYMIND_VGA_OCR:-1}"
[[ "$SYMIND_VGA_OCR" =~ ^[01]$ ]]
stage=stock-debian-input
image=debian-13-generic-amd64.qcow2
debianSHA=57c43b80ddfa1d097bbc97d4cade1b13e6804bbd292e529354a5abe492e43a4f9b215f38ec6229cd517621caa2970fba7905a3df5b7869de26faa42e5ad77795
base=https://cloud.debian.org/images/cloud/trixie/latest
public() { /usr/bin/curl -fLsS --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 120 --retry 1 "$@"; }
public -o "$root/debian.sums" "$base/SHA512SUMS"
[[ "$(awk -v f="$image" '$2==f{print $1}' "$root/debian.sums")" == "$debianSHA" ]]
public --max-filesize 1073741824 -o "$root/$image" "$base/$image"
printf '%s  %s\n' "$debianSHA" "$root/$image" | sha512sum --check --strict --status
chmod a-w "$root/$image"
printf 'SYMIND_DEBIAN Debian-image PASS sha512=%s\n' "$debianSHA"

stage=stock-electron-input
public --max-filesize 123515435 -o "$root/electron.zip" \
  'https://github.com/electron/electron/releases/download/v44.12.0/electron-v44.12.0-linux-x64.zip'
(umask 022; node "$tools/host-stage.mjs" "$repo" "$root/electron.zip" "$root/payload")

stage=host-signed-APT
timeout -k 10s 290s bash "$tools/signed-apt.sh" host "$root/host-apt" "$root/host-debs"
for deb in "$root"/host-debs/*.deb; do dpkg-deb --extract "$deb" "$root/qemu"; done
lib="$root/qemu/usr/lib/x86_64-linux-gnu:$root/qemu/lib/x86_64-linux-gnu"
modules="$root/qemu/usr/lib/x86_64-linux-gnu/qemu"
qemu="$root/qemu/usr/bin/qemu-system-x86_64"
img="$root/qemu/usr/bin/qemu-img"
iso="$root/qemu/usr/bin/xorriso"
bios="$root/qemu/usr/share/seabios/bios-256k.bin"
fw="$root/qemu/usr/share/qemu"
[[ -x "$qemu" && -x "$img" && -x "$iso" && -f "$bios" && -d "$fw" ]]
t() { env LD_LIBRARY_PATH="$lib" QEMU_MODULE_DIR="$modules" "$@"; }
for exec in "$qemu" "$img" "$iso"; do
  dependencies=$(t /usr/bin/ldd "$exec")
  [[ "$dependencies" != *'not found'* ]]
done
t "$qemu" -accel help | grep -qx tcg
qemuVersion=$(t "$qemu" --version | awk 'NR==1 && /^QEMU emulator version [0-9.]+ /{ print $4 }')
[[ "$qemuVersion" == 8.2.2 ]]
printf 'SYMIND_DEBIAN qemu-tooling PASS version=%s TCG=present\n' "$qemuVersion"
printf 'SYMIND_DEBIAN host-ledger sha256=%s\n' "$(sha256sum "$root/host-debs/package-ledger.tsv" | cut -d ' ' -f1)"

stage=stock-vga-no-storage-preflight
# Use explicit signed ROM from the extracted Noble SeaBIOS closure. Never
# resolve a distro absolute firmware symlink through the runner filesystem.
vgarom="$root/qemu/usr/share/seabios/vgabios-stdvga.bin"
[[ -f "$vgarom" && -s "$vgarom" && "$(realpath -- "$vgarom")" == "$vgarom" ]]
ocr=
lang=
if [[ "$SYMIND_VGA_OCR" == 1 ]]; then
  ocr="$root/qemu/usr/bin/tesseract"
  lang="$root/qemu/usr/share/tesseract-ocr/5/tessdata"
  model="$lang/eng.traineddata"
  [[ -x "$ocr" && "$(realpath -- "$ocr")" == "$ocr" &&
     -s "$model" && "$(realpath -- "$model")" == "$model" ]]
  dependencies=$(t /usr/bin/ldd "$ocr")
  [[ "$dependencies" != *'not found'* ]]
fi
printf 'SYMIND_DEBIAN vga-rom sha256=%s\n' "$(sha256sum "$vgarom" | cut -d ' ' -f1)"
mkdir -m 0700 -- "$root/f" "$root/g"
# Ensure the private Unix socket can fit sockaddr_un on this exact host.
[[ "${#root}" -le 94 ]]
vga=(-vga none -device "VGA,id=diag-vga,romfile=$vgarom" -display none -monitor none)
timeout -k 2s 20s env LD_LIBRARY_PATH="$lib" QEMU_MODULE_DIR="$modules" \
  "$qemu" -L "$fw" -bios "$bios" -machine q35 -accel tcg,thread=multi -cpu max -smp 2 -m 512 \
  -nic none "${vga[@]}" -qmp "unix:$root/f/qmp,server=on,wait=off" -no-reboot -serial none \
  -chardev "file,id=seabios,path=$root/f/firmware.log" -device isa-debugcon,iobase=0x402,chardev=seabios \
  >"$root/f/qemu.log" 2>&1 &
observer=$!
# Only a nonuniform exact PPM and, when enabled, known firmware graphics can
# pass preflight; the no-boot SeaBIOS receipt is independent of the display.
preflightRc=0
timeout -k 1s 17s env LD_LIBRARY_PATH="$lib" /usr/bin/python3 -I "$tools/vga-observe.py" \
  preflight "$root/f" "$ocr" "$lang" || preflightRc=$?
bootless=0
[[ -f "$root/f/firmware.log" && "$(stat -c %s "$root/f/firmware.log")" -le 1048576 ]] &&
  grep -aqF 'SeaBIOS (version ' "$root/f/firmware.log" &&
  grep -aqF 'No bootable device' "$root/f/firmware.log" && bootless=1
kill "$observer" 2>/dev/null || true
wait "$observer" 2>/dev/null || true
observer=
[[ "$preflightRc" == 0 && "$bootless" == 1 ]]
printf 'SYMIND_DEBIAN stock-vga-preflight PASS storage=none nic=none\n'
# Without a signed OCR classifier there is no categorical guest observation.
[[ "$SYMIND_VGA_OCR" == 1 ]] || { stage=vga-preflight-only-unclassified; exit 78; }

stage=guest-signed-APT
timeout -k 10s 350s bash "$tools/signed-apt.sh" guest "$root/guest-apt" "$root/payload/deps"
printf 'SYMIND_DEBIAN guest-ledger sha256=%s\n' "$(sha256sum "$root/payload/deps/package-ledger.tsv" | cut -d ' ' -f1)"
# Only validated canonical package identity records, with no paths or APT logs.
sed 's/^/SYMIND_DEBIAN guest-dependency /' "$root/payload/deps/package-ledger.tsv"

stage=fixed-read-only-seed
cat >"$root/payload/meta-data" <<'YAML'
instance-id: symind-70637ae-diagnostic
local-hostname: symind-disposable
YAML
{
cat <<'YAML'
#cloud-config
users: []
disable_root: true
ssh_pwauth: false
package_update: false
package_upgrade: false
write_files:
  - path: /run/symind-guest-acceptance.sh
    owner: root:root
    permissions: '0700'
    content: |
YAML
  sed 's/^/      /' "$tools/guest.sh"
cat <<'YAML'
bootcmd:
  - [/bin/sh, -c, "echo SYMIND_DEBIAN_PROBE cloud-bootcmd > /dev/ttyS0"]
runcmd:
  - [/bin/sh, -c, "echo SYMIND_DEBIAN_PROBE cloud-runcmd > /dev/ttyS0"]
  - [/bin/bash, /run/symind-guest-acceptance.sh]
power_state:
  mode: poweroff
  timeout: 720
  condition: true
YAML
} >"$root/payload/user-data"
(
  cd "$root/payload"
  for name in app-tree.txt installed-0.0.1.sha256 installed-0.0.2.sha256 symind-synthetic-acceptance_*.deb deps/*.deb; do
    [[ -f "$name" && ! -L "$name" ]]
    sha256sum -- "$name"
  done
) >"$root/payload/payload.sha256"
t "$iso" -as mkisofs -r -J -V CIDATA -o "$root/seed.iso" "$root/payload" >"$root/iso.log" 2>&1
[[ "$(blkid -p -s LABEL -o value "$root/seed.iso")" == CIDATA ]]
t "$iso" -indev "$root/seed.iso" -osirrox on -extract /meta-data "$root/iso-meta-data" \
  -extract /user-data "$root/iso-user-data" >"$root/iso-readback.log" 2>&1
cmp -s "$root/payload/meta-data" "$root/iso-meta-data"
cmp -s "$root/payload/user-data" "$root/iso-user-data"
printf 'SYMIND_DEBIAN seed-files PASS label=CIDATA byte-exact=meta-data,user-data\n'
t "$img" create -f qcow2 -F qcow2 -b "$root/$image" "$root/overlay.qcow2" >"$root/overlay.log" 2>&1
t "$img" info --output=json "$root/overlay.qcow2" | node -e '
  const s=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
  require("node:assert/strict").deepEqual([s.format,s["backing-filename-format"],s["full-backing-filename"]],
    ["qcow2","qcow2",process.argv[1]]);
' "$root/$image"
printf 'SYMIND_DEBIAN fixed-seed PASS sha256=%s\n' "$(sha256sum "$root/seed.iso" | cut -d ' ' -f1)"

stage=guest-boot-and-installed-app
# The observer can finish or fail independently; never promote its result to
# the application acceptance path. Timeout and exact guest witnesses stay fixed.
timeout -k 2s 108s env LD_LIBRARY_PATH="$lib" /usr/bin/python3 -I "$tools/vga-observe.py" \
  guest "$root/g" "$ocr" "$lang" &
observer=$!
rc=0
timeout -k 15s 720s env LD_LIBRARY_PATH="$lib" QEMU_MODULE_DIR="$modules" \
  "$qemu" -L "$fw" -bios "$bios" -machine q35 -accel tcg,thread=multi -cpu max -smp 2 -m 4096 \
  -nic none "${vga[@]}" -qmp "unix:$root/g/qmp,server=on,wait=off" -no-reboot -serial "file:$root/serial.log" \
  -serial "file:$root/receipts.log" \
  -chardev "file,id=seabios,path=$root/firmware.log" -device isa-debugcon,iobase=0x402,chardev=seabios \
  -drive "file=$root/overlay.qcow2,format=qcow2,if=virtio" \
  -drive "file=$root/seed.iso,format=raw,media=cdrom,readonly=on" >"$root/qemu.log" 2>&1 || rc=$?
kill "$observer" 2>/dev/null || true
wait "$observer" 2>/dev/null || true
observer=
# Observe only fixed buckets. Never forward serial, firmware or other VM logs.
node --input-type=module - "$root" "$rc" <<'BOOT_PROBE'
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [root, result] = process.argv.slice(2);
const read = (file, maximum) => {
  const path = join(root, file);
  try {
    const info = lstatSync(path);
    if (!info.isFile()) return { state: 'not-file', size: 0, text: '' };
    if (info.size > maximum) return { state: 'over-limit', size: info.size, text: '' };
    return { state: 'read', size: info.size, text: readFileSync(path, 'utf8').replaceAll('\r', '') };
  } catch {
    return { state: 'unavailable', size: 0, text: '' };
  }
};
const firmware = read('firmware.log', 1024 * 1024);
const serial = read('serial.log', 8 * 1024 * 1024);
const launcher = read('qemu.log', 256 * 1024);
const reached = pattern => Number(pattern.test(serial.text));
const debug = pattern => Number(pattern.test(firmware.text));
console.log('SYMIND_DEBIAN boot-observation', JSON.stringify({
  qemuExit: /^(?:0|[1-9][0-9]{0,2})$/.test(result) ? Number(result) : null,
  firmware: { state: firmware.state, bytes: firmware.size,
    banner: debug(/SeaBIOS \(version /),
    diskAttempt: debug(/Booting from Hard Disk/),
    cdAttempt: debug(/Booting from DVD\/CD/),
    bootEntry: debug(/Booting from [0-9a-f]{4}:[0-9a-f]{4}/i),
    diskNotBootable: debug(/Boot failed: not a bootable disk/),
    noBootDevice: debug(/No bootable device/) },
  serial: { state: serial.state, bytes: serial.size,
    bootloader: reached(/GRUB|Loading Linux/),
    linux: reached(/Linux version /), panic: reached(/Kernel panic - not syncing/),
    init: reached(/systemd\[1\]:/), emergency: reached(/emergency mode/),
    cloudInit: reached(/cloud-init|Cloud-init/),
    noCloud: reached(/DataSourceNoCloud/),
    seedBoot: reached(/^SYMIND_DEBIAN_PROBE cloud-bootcmd$/m),
    seedRun: reached(/^SYMIND_DEBIAN_PROBE cloud-runcmd$/m) },
  launcher: { state: launcher.state, bytes: launcher.size,
    termination: Number(/terminating on signal 15/.test(launcher.text)) },
}));
BOOT_PROBE
[[ -f "$root/serial.log" && "$(stat -c %s "$root/serial.log")" -le 8388608 ]]
# The boot UART is still observed above. Only the fixture UART can provide
# acceptance receipts, without relaxing the anchored whitelist.
[[ -f "$root/receipts.log" && ! -L "$root/receipts.log" &&
   "$(stat -c %s "$root/receipts.log")" -le 16384 ]]
tr -d '\r' <"$root/receipts.log" >"$root/receipt-lines"
grep -aE '^SYMIND_DEBIAN [A-Za-z0-9+._=,: -]{1,240}$' "$root/receipt-lines" >"$root/safe-receipts" || true
[[ $(wc -l <"$root/safe-receipts") -le 10 ]]
cat "$root/safe-receipts"
cmp -s "$root/receipt-lines" "$root/safe-receipts"
[[ "$rc" == 0 ]]
grep -q '^SYMIND_DEBIAN FAIL ' "$root/safe-receipts" && exit 1
diff -u <(printf '%s\n' guest-identity read-only-input guest-dependencies install-0.0.1 archive-0.0.1 install-0.0.2 archive-0.0.2 purge-and-hash FINAL) \
  <(awk '$3=="PASS"{print $2}' "$root/safe-receipts")
for version in 1 2; do
  [[ "$(grep -aExc "SYMIND_DEBIAN archive-0\\.0\\.$version PASS uid=1000 exact-installed-renderer=NoNewPrivs\\+seccomp protected-archive role=(argv|title)" "$root/safe-receipts")" == 1 ]]
done
grep -qx 'SYMIND_DEBIAN FINAL PASS versions=0.0.1,0.0.2 installed-launch=verified archive-recovery=verified chooser=injected' "$root/safe-receipts"
stage=backing-image-unchanged
printf '%s  %s\n' "$debianSHA" "$root/$image" | sha512sum --check --strict --status
printf 'SYMIND_DEBIAN wrapper PASS guest-backing-image-unchanged\n'
stage=completed
