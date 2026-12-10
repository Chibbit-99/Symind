#!/bin/bash
set -euo pipefail
umask 077
export LC_ALL=C
stage=guest-identity
trap 'rc=$?; printf "SYMIND_DEBIAN FAIL %s rc=%s\n" "$stage" "$rc" > /dev/ttyS0; exit "$rc"' ERR
say() { printf 'SYMIND_DEBIAN %s\n' "$1" > /dev/ttyS0; }
user=symindcheck
home=/home/symindcheck
media=/run/symind-acceptance-media
runtime=/opt/symind-synthetic-acceptance
pkg=symind-synthetic-acceptance
[[ "$(id -u)" == 0 && "$(uname -m)" == x86_64 &&
   "$(uname -r)" == 6.12.121+deb13-amd64 &&
   "$(systemd-detect-virt --vm)" == qemu ]]
grep -qx 'VERSION_ID="13"' /etc/os-release
[[ "$(< /sys/module/apparmor/parameters/enabled)" == Y &&
   "$(< /proc/sys/kernel/unprivileged_userns_clone)" == 1 ]]
[[ "$(ls -A /sys/class/net)" == lo ]]
if getent passwd "$user" >/dev/null || getent passwd 1000 >/dev/null || getent group 1000 >/dev/null; then false; fi
groupadd --gid 1000 "$user"
useradd --uid 1000 --gid 1000 --create-home --home-dir "$home" --shell /usr/sbin/nologin "$user"
[[ "$(id -u "$user")" == 1000 && "$(id -g "$user")" == 1000 && "$(id -G "$user")" == 1000 ]]
[[ ! -L "$home" && -d "$home" && "$(stat -c %u:%g "$home")" == 1000:1000 ]]
[[ ! -e "$runtime" && ! -e "$media" ]]
if dpkg-query -W "$pkg" >/dev/null 2>&1; then false; fi
say 'guest-identity PASS Debian=13 arch=x86_64 TCG=qemu uid=1000 AppArmor=enabled nic=none'

stage=read-only-input
install -d -m 0755 "$media"
mount -t iso9660 -o ro,nodev,nosuid,noexec /dev/disk/by-label/CIDATA "$media"
trap 'umount "$media" || true' EXIT
[[ "$(findmnt -n -o FSTYPE --target "$media")" == iso9660 ]]
findmnt -n -o OPTIONS --target "$media" | grep -Eq '(^|,)ro(,|$)'
cd "$media"
sha256sum --check --strict --status payload.sha256
say 'read-only-input PASS'

stage=guest-dependencies
# This closed list is provided by the host only after signed InRelease and
# package-hash provenance checks. The guest never downloads dependencies.
deps=("$media"/deps/*.deb)
[[ -f "${deps[0]}" ]]
export DEBIAN_FRONTEND=noninteractive
apt_log=/var/tmp/symind-dependencies.log
apt_rc=0
apt-get -o Acquire::Retries=0 --no-download -y install "${deps[@]}" >"$apt_log" 2>&1 || apt_rc=$?
if [[ "$apt_rc" != 0 ]]; then
  # Inspect only the existing private guest log. Send fixed flags, not lines,
  # package names, hostnames, paths, versions, or solver explanations.
  diagnostic='log=unavailable'
  if [[ -f "$apt_log" && ! -L "$apt_log" ]]; then
    log_bytes=$(stat -c %s -- "$apt_log" 2>/dev/null || true)
    if [[ "$log_bytes" =~ ^[0-9]{1,7}$ && "$log_bytes" -le 4194304 ]]; then
      diagnostic=$(awk '
        /[Uu]nmet dependencies|[Bb]roken packages|[Cc]onflicting dependencies|[Cc]ould not resolve dependencies|[Uu]nsatisfied dependencies|[Uu]nable to satisfy dependencies|[Cc]onflicting decisions|pkgProblemResolver/ { solver=1 }
        /(^|[[:blank:]])(PreDepends|Pre-Depends|Depends):.*(not installable|no installation candidate|unable to locate package|no available version)/ { missing=1 }
        /(^|[[:blank:]])(Breaks|Conflicts):/ { conflict=1 }
        /(^|[[:blank:]])(PreDepends|Pre-Depends|Depends):.*not going to be installed/ { notchosen=1 }
        /(^|[[:blank:]])(PreDepends|Pre-Depends|Depends):.*but .* is (installed|to be installed)/ { version=1 }
        /[Pp]ackages were downgraded|--allow-downgrades/ { downgrade=1 }
        /[Hh]eld packages were changed|--allow-change-held-packages/ { held=1 }
        /[Uu]nable to fetch some archives|[Cc]an.t find a source to download|[Ff]ailed to fetch|[Cc]ould not open file|[Hh]ash [Ss]um mismatch|[Uu]nsupported file .* given on commandline/ { archive=1 }
        /dpkg: error|[Ss]ub-process .*dpkg returned an error|[Ss]cript subprocess returned/ { dpkg=1 }
        /[Cc]ould not (open lock file|get lock)|[Uu]nable to lock/ { lock=1 }
        /[Nn]o space left on device|[Nn]ot enough free space/ { space=1 }
        /[Uu]nauthenticated packages|[Cc]ould not verify/ { auth=1 }
        END {
          printf "log=read solver=%d miss=%d notchosen=%d conflict=%d version=%d downgrade=%d held=%d archive=%d dpkg=%d lock=%d space=%d auth=%d", solver, missing, notchosen, conflict, version, downgrade, held, archive, dpkg, lock, space, auth
        }' "$apt_log" 2>/dev/null) || diagnostic='log=unreadable'
    elif [[ "$log_bytes" =~ ^[0-9]+$ ]]; then
      diagnostic='log=over-limit'
    fi
  fi
  say "guest-dependency-diagnostic $diagnostic"
  say "FAIL $stage rc=$apt_rc"
  exit "$apt_rc"
fi
command -v Xvfb xvfb-run xauth >/dev/null
say 'guest-dependencies PASS offline'

stage=private-profile
as_user() { runuser -u "$user" -- env -i HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/bin:/bin LC_ALL=C "$@"; }
root=$(as_user mktemp -d /var/tmp/symind-staged-acceptance-XXXXXXXX)
[[ "$root" == /var/tmp/symind-staged-acceptance-* && "$(realpath "$root")" == "$root" ]]
token=$(< /proc/sys/kernel/random/uuid)
printf '%s' "$token" | as_user tee "$root/.symind-synthetic-acceptance" >/dev/null
as_user chmod 600 "$root/.symind-synthetic-acceptance"
baseline_filters=$(as_user awk '/^Seccomp_filters:/ {print $2}' /proc/self/status)
[[ "$baseline_filters" =~ ^[0-9]+$ ]]

has_renderer() {
  local launcher=$1 path pid ppid remaining
  for path in /proc/[0-9]*; do
    pid=${path#/proc/}
    [[ "$(readlink "$path/exe" 2>/dev/null || true)" == "$runtime/electron" && -r "$path/status" ]] || continue
    grep -qzFx -- '--type=renderer' "$path/cmdline" 2>/dev/null || continue
    if grep -zEq -- '^--(no-sandbox|disable-setuid-sandbox)(=|$)' "$path/cmdline" 2>/dev/null; then return 1; fi
    awk -v inherited="$baseline_filters" '/^Uid:/ {uid=($2==1000 && $3==1000)} /^NoNewPrivs:/ {nnp=($2==1)}
         /^Seccomp:/ {seccomp=($2==2)} /^Seccomp_filters:/ {filters=($2>inherited)}
         END { exit !(uid && nnp && seccomp && filters) }' "$path/status" 2>/dev/null || continue
    # Require a live ancestor chain to this fixture's runuser launcher, not
    # any process in the guest that happens to have the same executable.
    for ((remaining=16; remaining>0 && pid>1; remaining--)); do
      if [[ "$pid" == "$launcher" ]]; then return 0; fi
      ppid=$(awk '/^PPid:/ {print $2}' "/proc/$pid/status" 2>/dev/null || true)
      [[ "$ppid" =~ ^[0-9]+$ ]] || break
      pid=$ppid
    done
  done
  return 1
}

for version in 0.0.1 0.0.2; do
  stage="install-$version"
  deb="$media/${pkg}_${version}_amd64.deb"
  dpkg --install "$deb" >/var/tmp/symind-dpkg.log 2>&1
  [[ "$(dpkg-query -W -f='${Status} ${Version} ${Architecture}' "$pkg")" == "install ok installed $version amd64" ]]
  [[ "$(realpath "$runtime/chrome-sandbox")" == "$runtime/chrome-sandbox" &&
     "$(stat -c '%u:%g:%a' "$runtime/chrome-sandbox")" == 0:0:4755 ]]
  (cd "$runtime"; sha256sum --check --strict --status "$media/installed-${version}.sha256")
  cmp -s <(find "$runtime/resources/app" -mindepth 1 -printf '%y %P\n' | sort) "$media/app-tree.txt"
  say "install-$version PASS root-dpkg package-hash app-tree and Chromium-helper verified"

  stage="renderer-$version"
  # Explicit argv; no inherited Node/Electron or sandbox override variables.
  # Guest root manages the package; runuser immediately drops to UID/GID1000.
  runuser -u "$user" -- env -i HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/bin:/bin LC_ALL=C \
    SYMIND_STAGED_ACCEPTANCE_ROOT="$root" SYMIND_STAGED_ACCEPTANCE_TOKEN="$token" \
    timeout -k 10s 95s xvfb-run -a -s '-screen 0 1280x1024x24 -nolisten tcp' "$runtime/electron" >/var/tmp/symind-electron.log 2>&1 &
  launch=$!
  sandbox=0
  for ((n=0; n<2000; n++)); do
    if has_renderer "$launch"; then sandbox=1; break; fi
    kill -0 "$launch" 2>/dev/null || break
    sleep 0.015
  done
  stage="archive-$version"
  wait "$launch"
  [[ "$sandbox" == 1 ]]
  grep -qx "Staged desktop acceptance $version passed." /var/tmp/symind-electron.log
  if [[ "$version" == 0.0.1 ]]; then [[ -s "$root/data/symind/symind-study.sqlite" && ! -e "$root/restored.sqlite" ]]; fi
  say "archive-$version PASS uid=1000 exact-installed-renderer=NoNewPrivs+seccomp protected-archive"
done

stage=purge-and-hash
original="$root/data/symind/symind-study.sqlite"
recovered="$root/restored.sqlite"
[[ -s "$original" && -s "$recovered" && ! "$original" -ef "$recovered" ]]
[[ "$(stat -c '%u:%g' "$original")" == 1000:1000 && "$(stat -c '%u:%g' "$recovered")" == 1000:1000 ]]
original_hash=$(sha256sum -- "$original" | cut -d ' ' -f1)
recovered_hash=$(sha256sum -- "$recovered" | cut -d ' ' -f1)
dpkg --purge "$pkg" >/var/tmp/symind-dpkg.log 2>&1
[[ ! -e "$runtime" ]]
[[ "$(sha256sum -- "$original" | cut -d ' ' -f1)" == "$original_hash" ]]
[[ "$(sha256sum -- "$recovered" | cut -d ' ' -f1)" == "$recovered_hash" ]]
printf 'SYMIND_DEBIAN purge-and-hash PASS original=%s recovered=%s\n' "$original_hash" "$recovered_hash" > /dev/ttyS0
say 'FINAL PASS versions=0.0.1,0.0.2 installed-launch=verified archive-recovery=verified chooser=injected'
