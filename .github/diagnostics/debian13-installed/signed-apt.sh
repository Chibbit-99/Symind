#!/bin/bash
# Run as ordinary user on the explicitly authorized hosted runner. All package
# state, lists, downloaded content and extraction go below a fresh work root.
set -euo pipefail
umask 077
export LC_ALL=C
[[ $# == 3 && $(id -u) != 0 &&
   "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ $(. /etc/os-release; printf '%s:%s' "$ID" "$VERSION_CODENAME") == ubuntu:noble ]]
mode=$1
state=$2
out=$3
[[ "$mode" == host || "$mode" == guest ]]
for dir in "$state" "$out"; do
  [[ "$dir" =~ ^/[A-Za-z0-9_./-]+$ && "$dir" == "$(realpath -m -- "$dir")" && ! -e "$dir" ]]
  mkdir -m 0700 -- "$dir"
done
mkdir -p "$state"/{lists/partial,archives/partial,apt.conf.d,sources.list.d,trusted.gpg.d,gnupg}
chmod 0700 "$state/gnupg"
: >"$state/status"
: >"$state/apt.conf"
: >"$state/sources.list"
: >"$state/preferences"
# APT_CONFIG is the first config read, so don't inherit host apt.conf.d
# hooks, mirrors, local package lists, trusted key directory or writable state.
cat >"$state/isolated.conf" <<CONF
Dir::Etc::Parts "$state/apt.conf.d";
Dir::Etc::main "$state/apt.conf";
Dir::Etc::sourcelist "$state/sources.list";
Dir::Etc::sourceparts "$state/sources.list.d";
Dir::Etc::trusted "$state/unused.gpg";
Dir::Etc::trustedparts "$state/trusted.gpg.d";
Dir::Etc::preferences "$state/preferences";
Dir::Etc::preferencesparts "-";
Dir::State "$state";
Dir::State::status "$state/status";
Dir::State::lists "$state/lists";
Dir::State::extended_states "$state/extended_states";
Dir::Cache "$state";
Dir::Cache::archives "$state/archives";
Dir::Cache::pkgcache "$state/pkgcache.bin";
Dir::Cache::srcpkgcache "$state/srcpkgcache.bin";
Dir::Log "$state";
APT::Architecture "amd64";
APT::Architectures { "amd64"; };
APT::Install-Recommends "false";
APT::Install-Suggests "false";
APT::Get::AllowUnauthenticated "false";
APT::Update::Error-Mode "any";
Acquire::AllowInsecureRepositories "false";
Acquire::AllowDowngradeToInsecureRepositories "false";
Acquire::Check-Valid-Until "true";
Acquire::Check-Date "true";
Acquire::Languages "none";
Acquire::Retries "1";
Acquire::https::Timeout "20";
CONF
curl_public() {
  /usr/bin/curl -fLsS --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 35 --retry 1 "$@"
}
key() {
  local file=$1 expected=$2 fpr
  curl_public -o "$state/$file.asc" "https://ftp-master.debian.org/keys/$file.asc"
  fpr=$(gpg --homedir "$state/gnupg" --batch --no-options --with-colons --show-keys "$state/$file.asc" |
    awk -F: '$1=="pub"{want=1} $1=="fpr" && want {print $10; want=0}')
  [[ "$fpr" == "$expected" ]]
  gpg --homedir "$state/gnupg" --batch --no-options --yes --dearmor --output "$state/$file.gpg" "$state/$file.asc"
}
if [[ "$mode" == host ]]; then
  # Read only the trusted runner's installed package inventory; this permits
  # loaded host libs to satisfy the solver. Force downloaded bytes for roots.
  cp -- /var/lib/dpkg/status "$state/status"
  ring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
  [[ -f "$ring" ]]
  printf 'deb [arch=amd64 signed-by=%s] https://archive.ubuntu.com/ubuntu noble main universe\ndeb [arch=amd64 signed-by=%s] https://archive.ubuntu.com/ubuntu noble-updates main universe\ndeb [arch=amd64 signed-by=%s] https://security.ubuntu.com/ubuntu noble-security main universe\n' \
    "$ring" "$ring" "$ring" >"$state/sources.list"
  roots=(qemu-system-x86 qemu-system-common qemu-system-data qemu-utils seabios xorriso)
  case "${SYMIND_VGA_OCR:-1}" in
    0) ;;
    1) roots+=(tesseract-ocr tesseract-ocr-eng) ;;
    *) exit 1 ;;
  esac
  flags=(--reinstall)
else
  # Independent official primary fingerprints, not trust-on-first-use.
  key archive-key-13 04B54C3CDCA79751B16BC6B5225629DF75B188BD
  key archive-key-13-security 5E04A1E3223A19A20706E20F9904613D4CCE68C6
  key release-13 41587F7DB8C774BCCF131416762F67A0B2C39DE4
  printf 'deb [arch=amd64 signed-by=%s,%s] https://deb.debian.org/debian trixie main\ndeb [arch=amd64 signed-by=%s] https://deb.debian.org/debian trixie-updates main\ndeb [arch=amd64 signed-by=%s] https://security.debian.org/debian-security trixie-security main\n' \
    "$state/archive-key-13.gpg" "$state/release-13.gpg" "$state/archive-key-13.gpg" "$state/archive-key-13-security.gpg" >"$state/sources.list"
  # Empty disposable dpkg status: never let Ubuntu satisfy a Debian guest
  # dependency. The solver downloads the guest's own amd64/all closure.
  roots=(xvfb xauth fonts-dejavu-core fontconfig dbus-x11 libgtk-3-0t64 libnss3 libnspr4 libatk1.0-0t64
    libatk-bridge2.0-0t64 libatspi2.0-0t64 libcairo2 libpango-1.0-0 libpangocairo-1.0-0
    libasound2t64 libcups2t64 libdrm2 libgbm1 libglib2.0-0t64 libexpat1 libx11-6 libx11-xcb1
    libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxcb1 libxkbcommon0 libxss1)
  flags=()
fi
export APT_CONFIG="$state/isolated.conf"
# Verify the *effective* config before contacting any repository. In
# particular, no runner apt.conf hook can write host caches or package state.
/usr/bin/apt-config dump >"$state/effective"
grep -iFx "Dir::State::status \"$state/status\";" "$state/effective" >/dev/null
grep -iFx "Dir::Etc::parts \"$state/apt.conf.d\";" "$state/effective" >/dev/null
grep -iFx "Dir::Cache::archives \"$state/archives\";" "$state/effective" >/dev/null
grep -iFx "APT::Update::Error-Mode \"any\";" "$state/effective" >/dev/null
if grep -Eiq '::(Pre|Post)-Invoke' "$state/effective"; then exit 1; fi
timeout -k 5s 100s /usr/bin/apt-get update >"$state/update.log" 2>&1
shopt -s nullglob
indeps=("$state"/lists/*_InRelease)
[[ ${#indeps[@]} == 3 ]]
for release in "${indeps[@]}"; do
  [[ -s "$release" && ! -L "$release" ]]
  sha256sum "$release" | awk '{print $1}'
done | sort >"$out/inrelease.sha256"
timeout -k 5s 150s /usr/bin/apt-get -y --download-only --no-install-recommends "${flags[@]}" install "${roots[@]}" \
  >"$state/download.log" 2>&1
debs=("$state"/archives/*.deb)
[[ ${#debs[@]} -gt 0 && ${#debs[@]} -le 256 ]]
: >"$state/seen"
: >"$state/ledger"
for deb in "${debs[@]}"; do
  [[ -f "$deb" && ! -L "$deb" ]]
  name=$(dpkg-deb -f "$deb" Package)
  ver=$(dpkg-deb -f "$deb" Version)
  arch=$(dpkg-deb -f "$deb" Architecture)
  [[ "$name" =~ ^[a-z0-9][a-z0-9+.-]+$ && "$ver" =~ ^[0-9][A-Za-z0-9.+:~_-]*$ && "$arch" =~ ^(amd64|all)$ ]]
  sum=$(/usr/bin/sha256sum "$deb" | cut -d ' ' -f1)
  from_index=$(/usr/bin/apt-cache show "$name=$ver" | awk -v wanted="$arch" '
    BEGIN { RS=""; FS="\n" }
    { arch=""; sum=""; for(i=1;i<=NF;i++){
      if($i ~ /^Architecture: /) arch=substr($i,15);
      if($i ~ /^SHA256: /) sum=substr($i,9)
    } if(arch==wanted && sum!="") print sum
    }' | sort -u)
  [[ "$from_index" == "$sum" ]]
  printf '%s\n' "$name" >>"$state/seen"
  target="${name}_${ver//:/%3a}_${arch}.deb"
  [[ ! -e "$out/$target" ]]
  cp -- "$deb" "$out/$target"
  printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$ver" "$arch" "$sum" "$target" >>"$state/ledger"
done
for name in "${roots[@]}"; do grep -qxF "$name" "$state/seen"; done
sort "$state/ledger" >"$out/package-ledger.tsv"
[[ "$(du -sm "$out" | cut -f1)" -le 768 ]]
printf 'SYMIND_DEBIAN signed-%s-closure PASS packages=%d\n' "$mode" "${#debs[@]}"
