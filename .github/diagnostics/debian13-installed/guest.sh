#!/bin/bash
set -euo pipefail
umask 077
export LC_ALL=C
stage=guest-identity
# Keep signed acceptance receipts off the Linux/NoCloud boot console.
# Configure only the dedicated second UART in the disposable guest.
receipt_tty=/dev/ttyS1
[[ -c "$receipt_tty" ]]
stty -F "$receipt_tty" 115200 raw -echo clocal
trap 'rc=$?; printf "SYMIND_DEBIAN FAIL %s rc=%s\n" "$stage" "$rc" > "$receipt_tty"; exit "$rc"' ERR
say() { printf 'SYMIND_DEBIAN %s\n' "$1" > "$receipt_tty"; }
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
# APT 3.0.3 --no-download can leave an uncached file: item as an
# unresolved archive basename before the dpkg planner. Use a fresh absolute
# archive cache containing only the already hash-verified read-only ISO bytes.
install_cache=$(mktemp -d /var/tmp/symind-apt-cache.XXXXXXXX)
[[ "$(realpath -- "$install_cache")" == "$install_cache" ]]
trap 'rm -rf -- "$install_cache"; umount "$media" || true' EXIT
mkdir -m 0700 "$install_cache/archives" "$install_cache/lists"
[[ "${#deps[@]}" -ge 1 && "${#deps[@]}" -le 256 ]]
for deb in "${deps[@]}"; do
  [[ -f "$deb" && ! -L "$deb" && -s "$deb" ]]
  filename=$(basename -- "$deb")
  [[ "$filename" =~ ^[a-z0-9][a-z0-9+.-]+_[0-9][A-Za-z0-9.+~%_-]*_(all|amd64)\.deb$ &&
     ! -e "$install_cache/archives/$filename" ]]
  cp -- "$deb" "$install_cache/archives/$filename"
  cmp -s -- "$deb" "$install_cache/archives/$filename"
done
export DEBIAN_FRONTEND=noninteractive
apt_log=/var/tmp/symind-dependencies.log
apt_rc=0
apt-get -o Acquire::Retries=0 -o "Dir::Cache::archives=$install_cache/archives" \
  -o "Dir::State::lists=$install_cache/lists" -o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=- \
  -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= --no-download -y install "${deps[@]}" >"$apt_log" 2>&1 || apt_rc=$?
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
  # A zero flag vector does not mean APT emitted no explanation. Project
  # only the fixed vocabulary below; never forward any token from the log.
  # Select up to three distinct error shapes, or two non-error tail shapes.
  if [[ "$diagnostic" == 'log=read '* ]]; then
    shapes=$(awk '
      BEGIN {
        vocabulary="a about access acquire acquired after all already an and archive archives are assembling authentication available bad been before broken but by cache can candidate cannot change changed command commandline configuration configure configured conflicting conflicts connect could corrupt corrupted data database deb debian declined dependencies dependency depends directory disk does down downgrade downgraded dpkg empty encountered error essential executable existing expected extract failed fetch file files fix for found from glob has hash have held ignoring in incomplete information input install installable installation installed installing internal invalid is it kernel list locate locked locking malformed manifest media member metadata method missing name need needed no not of on only open operation or order out package packages parse parsing permission possible pre processing problems process read reading recognized recover release remove removed reparsing required returned running script selected signature size skipped source sources space state status step subprocess supported system the this to transition unable unconfigured unrecognized unpack unpacked unpacking unresolved unsatisfied unsupported update upgrade upgraded upgrading used valid validation verify version want warning was were while with without wrong yes you"
        size=split(vocabulary, word, " ")
        for (i=1; i<=size; i++) allowed[word[i]]=1
        quote1=sprintf("%c",39)
        quote2=sprintf("%c",34)
        quote3=sprintf("%c",96)
      }
      function shape(line,    tokens,n,i,t,q,open,c,last,out,previous) {
        n=split(line,tokens,/[[:space:]]+/)
        for (i=1;i<=n && i<=22;i++) {
          t=tokens[i]
          if (t=="") continue
          c=substr(t,1,1)
          if (open!="") {
            if (index(t,open)) open=""
            q="masked"
          } else if (c==quote1 || c==quote2 || c==quote3) {
            if (!index(substr(t,2),c)) open=c
            q="masked"
          } else {
            t=tolower(t)
            sub(/[.,:;!?]+$/, "", t)
            if (t=="can" quote1 "t") t="cannot"
            if (t=="couldn" quote1 "t") t="could-not"
            if (t=="could-not" || t in allowed) q=t
            else q="masked"
          }
          if (q=="masked" && previous=="masked") continue
          if (length(out)+length(q)+1>130) { out=out " cut"; break }
          out=out (out=="" ? "" : " ") q
          previous=q
        }
        if (i<=n && out !~ / cut$/) out=out " cut"
        if (out=="") out="masked"
        return out
      }
      {
        line=substr($0,1,1024)
        gsub(/\033\[[0-9;]*[[:alpha:]]/, "", line)
        sub(/^[[:space:]]+/, "", line)
        if (line=="") next
        if (line ~ /^(E:|Error:)[[:space:]]/) {
          sub(/^(E:|Error:)[[:space:]]+/, "", line)
          hint=shape(line)
          if (head=="") head=hint
          else if (hint!=head && hint!=last && hint!=penultimate) {
            penultimate=last; last=hint
          }
        } else {
          hint=shape(line)
          if (hint!=tail) { previousTail=tail; tail=hint }
        }
      }
      END {
        if (head!="") {
          print "tagged " head
          if (penultimate!="") print "tagged " penultimate
          if (last!="") print "tagged " last
        } else {
          if (previousTail!="") print "tail " previousTail
          if (tail!="") print "tail " tail
        }
      }' "$apt_log" 2>/dev/null) || shapes=
    if [[ -n "$shapes" ]]; then
      while IFS= read -r shape; do say "guest-apt-shape $shape"; done <<<"$shapes"
    else
      say 'guest-apt-shape unavailable'
    fi
  fi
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

renderer_descends_from() {
  local pid=$1 launcher=$2 ppid remaining
  # Require a live ancestor chain to this fixture's runuser launcher.
  for ((remaining=16; remaining>0 && pid>1; remaining--)); do
    if [[ "$pid" == "$launcher" ]]; then return 0; fi
    ppid=$(awk '/^PPid:/ {print $2}' "/proc/$pid/status" 2>/dev/null || true)
    [[ "$ppid" =~ ^[0-9]+$ ]] || break
    pid=$ppid
  done
  return 1
}

# Chromium 152.0.7977.169 puts the renderer type first, then on Linux
# serializes the zygote child argv as an executable-prefixed process title.
# Only this exact fixed first slot is eligible, not a later substring.
renderer_arg_matches() {
  local first arg tail prefix="$runtime/electron --type=renderer"
  renderer_role_kind=none
  renderer_title_forbidden=0
  {
    IFS= read -r -d '' -n 8192 first || return 1
    if [[ "$first" == "$prefix"* ]]; then
      [[ "${#first}" -lt 8192 && "$first" != *[[:cntrl:]]* ]] || return 2
      [[ "$first" == "$prefix "* ]] || return 2
      tail=${first#"$prefix "}
      [[ "$tail" == --?* ]] || return 2
      # More than one type field or mixed flattened and nonempty argv records
      # cannot establish a role. Trailing NUL padding is harmless.
      [[ ! " $tail " =~ [[:space:]]--type(=|[[:space:]]) ]] || return 2
      arg=
      local padding=0
      while IFS= read -r -d '' -n 8192 arg; do
        [[ -z "$arg" && "$padding" -lt 8192 ]] || return 2
        padding=$((padding + 1))
      done
      [[ -z "$arg" ]] || return 2
      if [[ " $tail " =~ [[:space:]]--(no-sandbox|disable-setuid-sandbox)(=|[[:space:]]) ]]; then
        renderer_title_forbidden=1
      fi
      renderer_role_kind=title
      return 0
    fi
    # Keep ordinary exact NUL-token recognition. A capped read that didn't
    # reach a token boundary must never make a suffix look like a new arg.
    arg=$first
    while :; do
      [[ "${#arg}" -lt 8192 ]] || return 1
      if [[ "$arg" == --type=renderer ]]; then renderer_role_kind=argv; return 0; fi
      IFS= read -r -d '' -n 8192 arg || break
    done
  } 2>/dev/null < "$1"
  return 1
}

proc_start_ticks() {
  local row rest
  local -a fields
  IFS= read -r row 2>/dev/null < "$1/stat" || return 1
  # Strip through the final ')' of comm, which itself may contain ')'.
  rest=${row##*) }
  [[ "$rest" != "$row" ]] || return 1
  read -r -a fields <<<"$rest"
  [[ "${fields[19]:-}" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "${fields[19]}"
}

has_renderer() {
  local launcher=$1 path pid exe start after bits role role_rc
  for path in /proc/[0-9]*; do
    role_rc=0
    renderer_arg_matches "$path/cmdline" || role_rc=$?
    pid=${path#/proc/}
    if [[ "$role_rc" != 0 ]]; then
      if [[ "$role_rc" == 2 ]] && renderer_descends_from "$pid" "$launcher"; then
        renderer_title_rejected=1
      fi
      continue
    fi
    role=$renderer_role_kind
    # Arg identity is diagnostic only. Retain the exact executable, renderer,
    # ancestry, forbidden-args, UID and kernel sandbox requirements below.
    if ! renderer_descends_from "$pid" "$launcher"; then continue; fi
    owned_renderer_arg_seen=1
    if [[ "$role" == argv ]]; then renderer_typed_seen=1; else renderer_title_seen=1; fi
    start=$(proc_start_ticks "$path") || { renderer_proc_gone=1; continue; }
    if ! exe=$(readlink -v -- "$path/exe" 2>&1); then
      case "$exe" in
        *'Permission denied'*|*'Operation not permitted'*) renderer_exe_denied=1 ;;
        *'No such file or directory'*) renderer_proc_gone=1 ;;
        *) renderer_exe_unreadable=1 ;;
      esac
      continue
    fi
    if [[ "$exe" != "$runtime/electron" ]]; then renderer_exe_other=1; continue; fi
    exact_renderer_seen=1
    owned_renderer_seen=1
    if [[ "$renderer_title_forbidden" == 1 ]] ||
       grep -zEq -- '^--(no-sandbox|disable-setuid-sandbox)(=|$)' "$path/cmdline" 2>/dev/null; then
      renderer_bad_flag=1
      return 1
    fi
    bits=$(awk -v inherited="$baseline_filters" '/^Uid:/ {uid=($2==1000 && $3==1000)} /^NoNewPrivs:/ {nnp=($2==1)}
         /^Seccomp:/ {seccomp=($2==2)} /^Seccomp_filters:/ {filters=($2>inherited)}
         END { printf "%d%d%d%d", uid, nnp, seccomp, filters }' "$path/status" 2>/dev/null) || continue
    after=$(proc_start_ticks "$path") || { renderer_proc_gone=1; continue; }
    if [[ "$after" != "$start" ]]; then renderer_proc_gone=1; continue; fi
    renderer_sandbox_bits=$bits
    [[ "$bits" == 1111 ]] || continue
    # Repeat exact executable/type, forbidden argv and ancestry after the
    # positive sample; do not accept an ambiguous/reused process identity.
    [[ "$(readlink -- "$path/exe" 2>/dev/null || true)" == "$runtime/electron" ]] || continue
    renderer_arg_matches "$path/cmdline" && [[ "$renderer_role_kind" == "$role" ]] || continue
    if [[ "$renderer_title_forbidden" == 1 ]] ||
       grep -zEq -- '^--(no-sandbox|disable-setuid-sandbox)(=|$)' "$path/cmdline" 2>/dev/null; then
      renderer_bad_flag=1
      return 1
    fi
    if renderer_descends_from "$pid" "$launcher" &&
       [[ "$(proc_start_ticks "$path" || true)" == "$start" ]]; then return 0; fi
  done
  return 1
}

electron_failure_flags() {
  local log=$1 bytes
  if [[ ! -f "$log" || -L "$log" ]]; then printf 'log=unavailable'; return; fi
  bytes=$(stat -c %s -- "$log" 2>/dev/null || true)
  if [[ ! "$bytes" =~ ^[0-9]{1,7}$ || "$bytes" -gt 4194304 ]]; then printf 'log=over-limit'; return; fi
  # Count-only fixed classes and exact known protected-entry phase lines.
  # Some generic platform lines can be benign; flags are not a diagnosis.
  awk '
    /^Staged desktop acceptance (failed|timed out) while / {
      stop=($0 ~ /timed out/) ? "timeout" : "failed"
      if ($0 ~ /validating disposable acceptance profile\.$/) phase="before-panel";
      else if ($0 ~ /loading the bundled trusted panel\.$/) phase="loading-panel";
      else if ($0 ~ /saving a trial note and backing up through the trusted worker\.$/) phase="note-backup";
      else if ($0 ~ /reopening and searching the same device-local trial archive\.$/) phase="reopen-search";
      else if ($0 ~ /restoring the backup into a separate fresh archive through the worker\.$/) phase="separate-restore";
      else if ($0 ~ /revoking and draining the bundled host\.$/) phase="drain";
      else phase="other";
    }
    /^xvfb-run: error:/ { xvfb=1 }
    /Missing X server|Unable to open X display|The platform failed to initialize/ { display=1 }
    /No usable sandbox|SUID sandbox helper binary was found|Failed to move to new namespace|[Ss]andbox.*Operation not permitted/ { sandbox=1 }
    /error while loading shared libraries|cannot open shared object file|undefined symbol:/ { linkage=1 }
    /App threw an error during load|A JavaScript error occurred in the main process|ERR_MODULE_NOT_FOUND/ { appmain=1 }
    END {
      printf "log=read app=%s phase=%s xvfb=%d display=%d sandboxMessage=%d linkage=%d appmain=%d", stop==""?"none":stop, phase==""?"none":phase, xvfb, display, sandbox, linkage, appmain;
    }' "$log" 2>/dev/null || printf 'log=unreadable'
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
  electron_log=/var/tmp/symind-electron.log
  # Explicit argv; no inherited Node/Electron or sandbox override variables.
  # Guest root manages the package; runuser immediately drops to UID/GID1000.
  runuser -u "$user" -- env -i HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/bin:/bin LC_ALL=C \
    SYMIND_STAGED_ACCEPTANCE_ROOT="$root" SYMIND_STAGED_ACCEPTANCE_TOKEN="$token" \
    timeout -k 10s 95s xvfb-run -a -s '-screen 0 1280x1024x24 -nolisten tcp' "$runtime/electron" >"$electron_log" 2>&1 &
  launch=$!
  sandbox=0
  exact_renderer_seen=0
  owned_renderer_seen=0
  owned_renderer_arg_seen=0
  renderer_exe_denied=0
  renderer_proc_gone=0
  renderer_exe_unreadable=0
  renderer_exe_other=0
  renderer_bad_flag=0
  renderer_typed_seen=0
  renderer_title_seen=0
  renderer_title_rejected=0
  renderer_sandbox_bits=none
  renderer_polls=0
  for ((n=0; n<2000; n++)); do
    renderer_polls=$((renderer_polls + 1))
    if has_renderer "$launch"; then sandbox=1; break; fi
    kill -0 "$launch" 2>/dev/null || break
    sleep 0.015
  done
  launch_rc=0
  wait "$launch" || launch_rc=$?
  marker=0
  grep -qx "Staged desktop acceptance $version passed." "$electron_log" && marker=1
  original_exists=0
  recovered_exists=0
  [[ -s "$root/data/symind/symind-study.sqlite" ]] && original_exists=1
  [[ -e "$root/restored.sqlite" ]] && recovered_exists=1
  # Maintain original failure priority and the original v1 original-only
  # requirement. The later v2 purge-and-hash gates remain untouched.
  failure=
  failure_rc=1
  if [[ "$launch_rc" != 0 ]]; then failure="launcher-$version"; failure_rc=$launch_rc
  elif [[ "$sandbox" != 1 ]]; then failure="renderer-$version"
  elif [[ "$marker" != 1 ]]; then failure="archive-marker-$version"
  elif [[ "$version" == 0.0.1 && ( "$original_exists" != 1 || "$recovered_exists" != 0 ) ]]; then
    failure="archive-files-$version"
  fi
  if [[ -n "$failure" ]]; then
    details=$(electron_failure_flags "$electron_log")
    say "guest-electron-proc version=$version polls=$renderer_polls ownedArg=$owned_renderer_arg_seen exeDenied=$renderer_exe_denied gone=$renderer_proc_gone exeUnreadable=$renderer_exe_unreadable exeOther=$renderer_exe_other forbidden=$renderer_bad_flag bitsUidNnpSeccompFilters=$renderer_sandbox_bits typed=$renderer_typed_seen title=$renderer_title_seen titleRejected=$renderer_title_rejected"
    say "guest-electron-diagnostic version=$version exit=$launch_rc exactRenderer=$exact_renderer_seen ownedRenderer=$owned_renderer_seen sandbox=$sandbox marker=$marker original=$original_exists recovered=$recovered_exists $details"
    say "FAIL $failure rc=$failure_rc"
    exit "$failure_rc"
  fi
  say "archive-$version PASS uid=1000 exact-installed-renderer=NoNewPrivs+seccomp protected-archive role=$renderer_role_kind"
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
printf 'SYMIND_DEBIAN purge-and-hash PASS original=%s recovered=%s\n' "$original_hash" "$recovered_hash" > "$receipt_tty"
say 'FINAL PASS versions=0.0.1,0.0.2 installed-launch=verified archive-recovery=verified chooser=injected'
