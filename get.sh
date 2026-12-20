#!/bin/sh
# Hedge bootstrap. Installs what Hedge needs, fetches the engine at a pinned
# ref, installs its packages, puts hedge on the login PATH, then runs
# hedge setup, or hedge apply when --profile names a profile.
#
#   sh get.sh [--ref <ref>] [--profile <dir> | --install-only] [-- <flags for hedge>]
#
# Running it again picks up where it stopped: every step skips what is done.
set -eu

say() { printf 'Hedge: %s\n' "$*" >&2; }
fail() {
  say "$*"
  [ "$(sed -n 2p "$HOME/.local/bin/hedge" 2>/dev/null)" != "# Hedge" ] || say "Stuck? Run hedge triage. It shows a report of this setup that you can send to the Hedge maintainer."
  exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }

profile=
install_only=
ref_flag=
ref_given=
while [ $# -gt 0 ]; do
  case "$1" in
    --ref|--profile-ref) [ -z "$ref_given" ] || fail "Give --ref only once."; [ $# -ge 2 ] && [ -n "$2" ] && [ "${2#-}" = "$2" ] || fail "--ref needs a value. Put flags for hedge after --."; ref_flag=$2; ref_given=$1; shift 2 ;;
    --profile) [ $# -ge 2 ] && [ -n "$2" ] && [ "${2#-}" = "$2" ] || fail "--profile needs a directory. Put flags for hedge after --."; profile=$2; shift 2 ;;
    --install-only) install_only=1; shift ;;
    --) shift; break ;;
    *) fail "unknown option $1. Put flags for hedge after --." ;;
  esac
done

preview=
for arg in "$@"; do [ "$arg" != --dry-run ] || preview=1; done

[ "$(id -u)" -ne 0 ] || fail "run this as your login user, without sudo."

fleet_on_mac() {
  unsure="so it cannot rule out an earlier Fleet on this Mac, and it installed nothing"
  for dir in "$HOME/Library" "$HOME/Library/LaunchAgents"; do
    if [ -e "$dir" ] || [ -L "$dir" ]; then
      [ -d "$dir" ] && [ -r "$dir" ] && [ -x "$dir" ] || fail "get.sh could not read $dir, $unsure. Make it a folder you can read, then run $rerun again."
    fi
  done
  listed=$(launchctl list 2>/dev/null) || fail "launchctl list failed, $unsure. Run launchctl list to see why, then run $rerun again."
  old_jobs=$({
    for plist in "$HOME"/Library/LaunchAgents/*.plist; do { [ -e "$plist" ] || [ -L "$plist" ]; } && basename "$plist" .plist; done
    printf '%s\n' "$listed" | cut -f 3-
  } | grep -E '^(dev[.]fleet|com[.]fleet)[.][A-Za-z0-9._-]+$' | sort -u) || fail "get.sh could not sort the launchd jobs on this Mac, $unsure. Run $rerun again."
  [ -z "$old_jobs" ] || return 0
  for old in .config/fleet .local/state/fleet .local/share/fleet .local/share/fleet-cli-proxy .local/share/fleet-hub-https .local/share/fleet-mcphub .ssh/fleet_ed25519 .ssh/fleet_ed25519.pub .ssh/fleet-allowed-signers .ssh/fleet-coder-git.pub .ssh/fleet-peers.conf; do
    if [ -e "$HOME/$old" ] || [ -L "$HOME/$old" ]; then return 0; fi
  done
  return 1
}

retire_mac_jobs() {
  uid=$(id -u)
  if [ -n "$preview" ]; then
    while IFS= read -r label; do
      [ -z "$label" ] || say "This is a preview, so Hedge did not stop or turn off the launchd job $label of an earlier Fleet. Without --dry-run, get.sh stops it and turns it off."
    done <<EOF_JOBS
$old_jobs
EOF_JOBS
    return
  fi
  not_off=
  while IFS= read -r label <&3; do
    [ -n "$label" ] || continue
    target="gui/$uid/$label"
    launchctl bootout "$target" >/dev/null 2>&1 || :
    launchctl disable "$target" >/dev/null 2>&1 || :
    off=yes
    loaded=0
    launchctl print "$target" >/dev/null 2>&1 || loaded=$?
    if [ "$loaded" -ne 113 ]; then
      say "the launchd job $label of an earlier Fleet still runs. Stop it with: launchctl bootout $target"
      off=
    fi
    listed=$(launchctl print-disabled "gui/$uid" 2>/dev/null) && listed_ok=yes || listed_ok=
    if [ -z "$listed_ok" ] || ! printf '%s\n' "$listed" | grep -F "\"$label\" =>" | grep -Eq '=> (disabled|true)$'; then
      say "launchd still has the job $label of an earlier Fleet turned on, so it starts again at the next login. Turn it off with: launchctl disable $target"
      off=
    fi
    if [ -n "$off" ]; then
      say "stopped and turned off the launchd job $label of an earlier Fleet, and kept its files."
    else
      not_off="$not_off${not_off:+, }$label"
    fi
  done 3<<EOF_JOBS
$old_jobs
EOF_JOBS
  if [ -n "$not_off" ]; then
    say "these launchd jobs of an earlier Fleet are not off yet: $not_off. Run the commands above, then run $rerun again."
    exit 1
  fi
}

os=$(uname -s)
rerun=get.sh
[ "$os" != Darwin ] || rerun="the same command"
if [ "$os" = Darwin ] && fleet_on_mac; then
  for arg in "$@"; do [ "$arg" = --dry-run ] || fail "on a Mac that ran Fleet, get.sh takes only --dry-run after --, not $arg."; done
  retire_mac_jobs
  say "Hedge does not move an earlier Fleet on a Mac yet, so get.sh installed nothing here. To set up Hedge on a Linux machine instead, follow https://posthog.github.io/hedge/#start"
  [ -n "$old_jobs" ] || exit 1
  exit 0
fi

engine_slug=PostHog/hedge
default_engine_dir=$HOME/.local/share/hedge/engine
bun_version=1.4.4
gh_mac_version=2.106.0

setting() {
  value=$2
  from=
  if eval "[ -n \"\${HEDGE_$1+set}\" ]"; then from=HEDGE_$1; elif eval "[ -n \"\${FLEET_$1+set}\" ]"; then from=FLEET_$1; fi
  [ -z "$from" ] || eval "value=\$$from"
  [ -z "$from" ] || [ -n "$value" ] || fail "$from is set but empty. Unset it or give it a value."
}

in_fleet_path() {
  for home in "$HOME" "$(CDPATH='' cd -- "$HOME" && pwd -P)"; do
    for old in .config/fleet .local/state/fleet .local/share/fleet .local/share/fleet-cli-proxy .local/share/fleet-hub-https .local/share/fleet-mcphub; do
      case "$1/" in "$home/$old/"*) return 0 ;; esac
    done
  done
  return 1
}

real_path() {
  rest=
  path=$1
  while [ ! -d "$path" ]; do
    rest="/${path##*/}$rest"
    path=${path%/*}
    [ -n "$path" ] || path=/
  done
  printf '%s%s\n' "$(CDPATH='' cd -- "$path" && pwd -P)" "$rest"
}

leads_into_fleet() { in_fleet_path "$1" || in_fleet_path "$(real_path "$1")"; }

fleet_link() {
  path=$1
  while [ "$path" != "$HOME" ] && [ -n "$path" ]; do
    if [ -L "$path" ] && leads_into_fleet "$path"; then first=$path; fi
    path=${path%/*}
  done
  printf '%s\n' "${first:-$1}"
}

refuse_fleet() {
  first=
  ! leads_into_fleet "$1" || fail "$(fleet_link "$1") leads into a Fleet path from before the rename. Move that link away, then run $rerun again."
}

fleet_checkout() {
  [ -d "$1" ] || return 1
  { [ -e "$1/fleet" ] && [ ! -e "$1/hedge" ]; } && return 0
  case "$(git -C "$1" remote get-url origin 2>/dev/null)" in */fleet-engine|*/fleet-engine.git) return 0 ;; esac
  return 1
}

fleet_engine=$HOME/.local/share/fleet/engine
fleet_wrapper=$HOME/.local/bin/fleet

custom_fleet_engine() {
  [ "$(sed -n 2p "$fleet_wrapper" 2>/dev/null)" = "# Fleet" ] || return 1
  named=$(sed -n "s|^exec sh '\\(.*\\)/fleet' \"\\\$@\"\$|\\1|p" "$fleet_wrapper" 2>/dev/null | head -n 1)
  case "$named" in *"'"*) return 0 ;; /*) ;; *) return 0 ;; esac
  [ "$named" != "$fleet_engine" ] && [ "$(real_path "$named")" != "$(real_path "$fleet_engine")" ]
}

if [ -L "$fleet_engine" ]; then
  fail "$fleet_engine is a link, and Hedge finds and stops only a Fleet engine that sits in $fleet_engine itself, so Hedge changed nothing. Stop Fleet's services, cron jobs and fleet: tasks in T3 Code by hand and delete the link $fleet_engine, or move the engine to $fleet_engine in place of the link. Then run $rerun again."
fi

if custom_fleet_engine; then
  folder=$(printf '%s' "$named" | sed "s/'\\\\''/'/g")
  fail "$fleet_wrapper runs a Fleet engine in ${folder:-a folder that Hedge cannot read from that file}, and Hedge finds and stops only the Fleet engine in $fleet_engine, so Hedge changed nothing. Stop Fleet's services, cron jobs and fleet: tasks in T3 Code by hand and delete $fleet_wrapper, or move the engine to $fleet_engine and change the path in $fleet_wrapper to match. Then run $rerun again."
fi

setting ENGINE_REPO "https://github.com/$engine_slug.git"
engine_repo=$value
local_engine=
case "$engine_repo" in
  "https://github.com/$engine_slug.git") ;;
  /*|file:///*) [ -d "${engine_repo#file://}" ] || fail "Missing local engine checkout."; local_engine=yes ;;
  *) fail "Remote engine installs require verified PostHog/hedge releases." ;;
esac
setting ENGINE_REF stable
ref=$value
[ -z "$ref_given" ] || ref=$ref_flag
if [ -n "$local_engine" ]; then
  [ "$ref" != stable ] || ref=main
else
  case "$ref" in
    main) ref=stable ;;
    stable|v*) ;;
    *) fail "Choose a stable Hedge release. To opt in to nightly, run hedge update --channel nightly." ;;
  esac
fi
setting ENGINE_DIR "$default_engine_dir"
engine_dir=$value
case "$engine_dir" in /*) ;; *) engine_dir="$PWD/$engine_dir" ;; esac
if [ -n "$from" ] && leads_into_fleet "$engine_dir"; then
  say "$from points into a Fleet path from before the rename, so the engine goes to $default_engine_dir."
  engine_dir=$default_engine_dir
elif [ -n "$from" ] && fleet_checkout "$engine_dir"; then
  say "$engine_dir is the engine from before the rename, so the engine goes to $default_engine_dir."
  engine_dir=$default_engine_dir
fi
for destination in "$engine_dir" "$HOME/.local/state/hedge"; do refuse_fleet "$destination"; done

export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"

# hedge setup reads this log to time the whole install, from this line on.
install_log="$HOME/.local/state/hedge/logs/install-timings"
mkdir -p "${install_log%/*}"
printf 'start %s\n' "$(date +%s)" >"$install_log"
ended() { printf '%s %s%s\n' "$1" "$(date +%s)" "${2:+ $2}" >>"$install_log"; }

retry() {
  tries=1
  until "$@"; do
    [ "$tries" -lt 3 ] || return 1
    sleep "$tries"
    tries=$((tries + 1))
  done
}

fetch_once() {
  out=$(curl -fsSL --connect-timeout 20 --speed-limit 1024 --speed-time 60 "$@") && printf '%s' "$out"
}

fetch() { retry fetch_once "$@"; }

download() {
  file=$(mktemp)
  fetch "$1" -o "$file" || fail "could not download $1."
  printf '%s\n' "$file"
}

sha256() {
  if [ "$os" = Darwin ]; then shasum -a 256 "$1" | cut -c1-64; else sha256sum "$1" | cut -c1-64; fi
}

unzip_to() {
  if [ "$os" = Darwin ]; then ditto -x -k "$1" "$2"; else python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$1" "$2"; fi
}

chip() {
  if [ "$os" = Darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || :)" = 1 ]; then echo arm64; else uname -m; fi
}

developer_tools() {
  dev=$(xcode-select -p 2>/dev/null) && "$dev/usr/bin/git" --version >/dev/null 2>&1 && return 0
  refused=$(xcode-select --install 2>&1 >/dev/null) || fail "Hedge needs Apple's Command Line Tools with a git that runs, and macOS refused to install them: $refused. Repair them, or choose a working folder with xcode-select --switch, then run the same command again."
  fail "Hedge needs Apple's Command Line Tools, and they are not installed. get.sh asked macOS to install them: finish the window that opens, then run the same command again. If no window opens, run xcode-select --install."
}

mac_gh() {
  if [ -e "$HOME/.local/bin/gh" ] || [ -L "$HOME/.local/bin/gh" ]; then
    fail "the file at ~/.local/bin/gh is in the way: it is not a gh that runs. Move it aside, then run the same command again."
  fi
  case "$(chip)" in
    arm64) name="gh_${gh_mac_version}_macOS_arm64"; sum=22b2b723dfbc69b6022b1b08604ff51c0db5aa8b6774b4ced1a47b8413a995d6 ;;
    x86_64) name="gh_${gh_mac_version}_macOS_amd64"; sum=f43a04a5ffe0717e2e39d7591cbc50db24c6c38d09d0ea4998be27cd197758e3 ;;
    *) fail "no gh build for $(uname -m). Install gh from https://cli.github.com." ;;
  esac
  work=$(mktemp -d)
  fetch "https://github.com/cli/cli/releases/download/v$gh_mac_version/$name.zip" -o "$work/gh.zip" || fail "could not download gh."
  [ "$(sha256 "$work/gh.zip")" = "$sum" ] || fail "gh checksum mismatch."
  unzip_to "$work/gh.zip" "$work"
  mkdir -p "$HOME/.local/bin"
  install -m 755 "$work/$name/bin/gh" "$HOME/.local/bin/gh"
  rm -rf "$work"
}

linux_gh() {
  case "$(uname -m)" in
    aarch64|arm64) arch=arm64 ;;
    x86_64|amd64) arch=amd64 ;;
    *) fail "no gh build for $(uname -m). Install gh from https://cli.github.com." ;;
  esac
  latest=$(fetch -I -o /dev/null -w '%{url_effective}' https://github.com/cli/cli/releases/latest) || fail "could not find the latest gh release."
  version=${latest##*/v}
  name="gh_${version}_linux_${arch}"
  work=$(mktemp -d)
  fetch "https://github.com/cli/cli/releases/download/v$version/$name.tar.gz" -o "$work/gh.tar.gz" || fail "could not download gh."
  fetch "https://github.com/cli/cli/releases/download/v$version/gh_${version}_checksums.txt" -o "$work/sums" || fail "could not download gh checksums."
  (cd "$work" && grep " $name.tar.gz\$" sums | sed "s/$name.tar.gz/gh.tar.gz/" | sha256sum -c --status -) || fail "gh checksum mismatch."
  tar -xzf "$work/gh.tar.gz" -C "$work"
  mkdir -p "$HOME/.local/bin"
  install -m 755 "$work/$name/bin/gh" "$HOME/.local/bin/gh"
  rm -rf "$work"
}

direct_bun() {
  case "$os $(chip)" in
    "Linux aarch64"|"Linux arm64") target=linux-aarch64; sum=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e ;;
    "Linux x86_64"|"Linux amd64") target=linux-x64; sum=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c ;;
    "Darwin arm64") target=darwin-aarch64; sum=c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510 ;;
    "Darwin x86_64") target=darwin-x64; sum=50a3491f73abc2fe81673171a85762d3bc2cc1680ccecadd983de99adf77977e ;;
    *) fail "no Bun build for $(uname -m). Install Bun from https://bun.sh." ;;
  esac
  work=$(mktemp -d)
  fetch "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/bun-$target.zip" -o "$work/bun.zip" || fail "could not download Bun."
  [ "$(sha256 "$work/bun.zip")" = "$sum" ] || fail "Bun checksum mismatch."
  unzip_to "$work/bun.zip" "$work"
  mkdir -p "$HOME/.bun/bin"
  install -m 755 "$work/bun-$target/bun" "$HOME/.bun/bin/bun"
  rm -rf "$work"
}

t3_nightly() {
  feed=$(fetch https://github.com/pingdotgg/t3code/releases.atom) || return 0
  printf '%s\n' "$feed" | sed -n 's|.*/releases/tag/v\([0-9][0-9.]*-nightly\.[0-9]*\.[0-9]*\)".*|\1|p' | head -n 1
}

t3_cli() {
  has t3 && return 0
  installer=$(download https://t3.codes/install.sh)
  version=$(t3_nightly)
  limited=$(mktemp -d)
  quoted=$(command -v curl | sed "s/'/'\\\\''/g")
  printf "#!/bin/sh\nexec '%s' --connect-timeout 20 --speed-limit 1024 --speed-time 60 \"\$@\"\n" "$quoted" >"$limited/curl"
  chmod 755 "$limited/curl"
  installed=
  retry env PATH="$limited:$PATH" T3CODE_CHANNEL=nightly T3CODE_VERSION="$version" sh "$installer" && installed=1
  rm -rf "$limited"
  [ -n "$installed" ] || fail "T3 Code did not install."
}

fetch_engine() {
  if [ -d "$engine_dir" ] && [ ! -d "$engine_dir/.git" ] && [ -n "$(ls -A "$engine_dir")" ]; then
    fail "$engine_dir holds files that are not a Hedge engine. Move them away, or set HEDGE_ENGINE_DIR."
  fi
  mkdir -p "$engine_dir"
  engine_dir=$(CDPATH='' cd -- "$engine_dir" && pwd)
  [ -d "$engine_dir/.git" ] || git -C "$engine_dir" init -q
  [ -z "$(git -C "$engine_dir" status --porcelain)" ] || fail "$engine_dir has local changes. Save them elsewhere and remove them, then run this again."
  if [ -z "$local_engine" ]; then
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    source_url="https://raw.githubusercontent.com/$engine_slug/1e4b7b628020ff51a3e6a09b45a083ba236f3164/src"
    fetch "$source_url/release.ts" -o "$work/release.ts" || fail "could not download the verifier."
    fetch "$source_url/lock.ts" -o "$work/lock.ts" || fail "could not download the release lock."
    [ "$(sha256 "$work/release.ts")" = "1983e63e25a19d5377e1471d1b416e937a6860a47323140eb841d1626cc760bc" ] || fail "release verifier checksum mismatch."
    [ "$(sha256 "$work/lock.ts")" = "20e89c70391b01720e5baeb55846d2e06fbfbb74199fcfc0568972e381afdae7" ] || fail "release lock checksum mismatch."
    if [ "$ref" = stable ]; then
      ref=$(bun --no-env-file --config=/dev/null "$work/release.ts" "$engine_dir") || fail "could not install a verified release."
    elif [ "$ref_given" = --profile-ref ]; then
      ref=$(bun --no-env-file --config=/dev/null "$work/release.ts" "$engine_dir" --profile-ref "$ref") || fail "could not install a verified release for this profile."
    else
      ref=$(bun --no-env-file --config=/dev/null "$work/release.ts" "$engine_dir" "$ref") || fail "could not install the verified release."
    fi
    git -C "$engine_dir" remote get-url origin >/dev/null 2>&1 || git -C "$engine_dir" remote add origin "$engine_repo"
    git -C "$engine_dir" remote set-url origin "$engine_repo"
    rm -rf "$work"
    trap - EXIT
    return
  fi
  if git -C "$engine_dir" config --local --get hedge.release >/dev/null; then fail "Use a separate directory for a local checkout."; fi
  if ! origin=$(git -C "$engine_dir" config --local --get remote.origin.url 2>/dev/null); then
    git -C "$engine_dir" remote add origin "$engine_repo"
  elif [ "$origin" != "$engine_repo" ]; then
    case "$origin" in /*|file:///*) ;; *) fail "Use a separate directory for a local checkout." ;; esac
    say "The engine now comes from $engine_repo instead of $origin."
    git -C "$engine_dir" remote set-url origin "$engine_repo"
  fi
  git -C "$engine_dir" fetch -q --depth 1 --tags origin "$ref" || fail "could not fetch the engine at $ref from $engine_repo."
  git -C "$engine_dir" checkout -q --force --detach FETCH_HEAD
}

install_packages() {
  log=$(mktemp)
  if ! (cd "$engine_dir" && bun install --frozen-lockfile --production) >"$log" 2>&1; then
    cat "$log" >&2
    rm -f "$log"
    fail "could not install the engine's packages in $engine_dir."
  fi
  rm -f "$log"
}

ours() {
  ! { [ -e "$1" ] || [ -L "$1" ]; } || [ "$(sed -n 2p "$1" 2>/dev/null)" = "# Hedge" ] || [ "$(sed -n 2p "$1" 2>/dev/null)" = "# Fleet" ]
}

link_command() {
  [ "$1" = hedge ] || [ -e "$bin_dir/$1" ] || return 0
  if ! ours "$bin_dir/$1"; then
    [ "$1" != hedge ] || say "$bin_dir/hedge is not Hedge's, so it stays as it is. Run Hedge with sh $engine_dir/hedge."
    return 0
  fi
  wrapper=$(mktemp "$bin_dir/$1.XXXXXX")
  printf "#!/bin/sh\n# Hedge\nexec sh '%s' \"\$@\"\n" "$quoted" >"$wrapper"
  chmod 755 "$wrapper"
  mv -f "$wrapper" "$bin_dir/$1"
}

link_hedge() {
  bin_dir="$HOME/.local/bin"
  mkdir -p "$bin_dir"
  quoted=$(printf '%s' "$launcher" | sed "s/'/'\\\\''/g")
  link_command hedge
}

add_login_line() {
  [ ! -s "$1" ] || [ -z "$(tail -c 1 "$1")" ] || printf '\n' >>"$1"
  printf '%s\n' "$2" >>"$1"
}

login_path() {
  dirs="\$HOME/.local/bin \$HOME/.bun/bin"
  shell=${SHELL:-}
  [ -n "$shell" ] || [ "$os" != Darwin ] || shell=zsh
  case "${shell##*/}" in
    zsh) file=.zprofile ;;
    bash) file=.profile; [ ! -f "$HOME/.bash_login" ] || file=.bash_login; [ ! -f "$HOME/.bash_profile" ] || file=.bash_profile ;;
    fish) file=.config/fish/conf.d/hedge.fish ;;
    *) file=.profile ;;
  esac
  if [ "$file" = .config/fish/conf.d/hedge.fish ]; then
    line="fish_add_path --global $dirs"
    [ "$(cat "$HOME/$file" 2>/dev/null)" != "$line" ] || return 0
    mkdir -p "$HOME/.config/fish/conf.d"
    printf '%s\n' "$line" >"$HOME/$file"
  else
    line="export PATH=\"$(printf '%s' "$dirs" | tr ' ' ':'):\$PATH\" # Added by Hedge"
    ! grep -qxF "$line" "$HOME/$file" 2>/dev/null || return 0
    add_login_line "$HOME/$file" "$line"
  fi
  say "Open a new terminal to use hedge. ~/$file now puts ~/.local/bin and ~/.bun/bin on your PATH."
}

if [ "$os" = Darwin ]; then
  for tool in curl shasum ditto; do has "$tool" || fail "install $tool first."; done
  developer_tools
  has gh || mac_gh
  has bun || direct_bun
  ended tools
else
  [ "$os" = Linux ] || fail "Hedge runs on Linux and macOS, not on $os."
  for tool in curl git tar sha256sum python3; do has "$tool" || fail "install $tool first."; done
  has gh || linux_gh
  has bun || direct_bun
  ended tools
  t3_cli
fi
ended t3
if [ -z "$local_engine" ]; then
  installed_bun=$(bun --version) || installed_bun=
  case "$installed_bun" in
    0.* | 1.[0-2].* | 1.3.[0-2] | *[!0-9.]*) installed_bun= ;;
  esac
  printf '%s\n' "$installed_bun" | grep -Eq '^[1-9][0-9]*\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' ||
    fail "Hedge needs Bun 1.3.3 or newer. Run bun upgrade, then retry."
fi
supports_attestations() {
  help=$(GH_HOST=github.com gh attestation verify --help 2>/dev/null) || return 1
  for flag in --bundle --signer-workflow --signer-digest --source-ref --source-digest --deny-self-hosted-runners; do
    printf '%s\n' "$help" | grep -Eq "(^|[[:space:]])$flag([[:space:]]|$)" || return 1
  done
}
if [ -z "$local_engine" ] && ! supports_attestations; then
  if [ -e "$HOME/.local/bin/gh" ] || [ -L "$HOME/.local/bin/gh" ]; then
    fail "Upgrade ~/.local/bin/gh to a version with gh attestation verify, then retry."
  fi
  if [ "$os" = Darwin ]; then mac_gh; else linux_gh; fi
  hash -r
fi
has git || fail "git is missing."
fetch_engine
ended engine
[ -z "$local_engine" ] || install_packages
ended packages
launcher="$engine_dir/hedge"
[ -e "$launcher" ] || launcher="$engine_dir/fleet"
link_hedge
login_path
say "Engine ready at $ref in $engine_dir."

machine="$HOME/.config/hedge/machine.json"
pending="$HOME/.local/state/hedge/fleet-apply-pending"
renamed=
[ "$os" = Darwin ] || [ "${launcher##*/}" != hedge ] || [ -n "$preview" ] || renamed=1
if [ -n "$renamed" ]; then
  sh "$launcher" retire-fleet || fail "Fleet may still run, so Hedge copied and applied nothing. Stop each piece named above by hand, then run $rerun again."
  [ -e "$machine" ] || : >"$pending"
  sh "$launcher" import-fleet || fail "could not copy the setup from before the rename."
  grep -q '"profileDir"' "$machine" 2>/dev/null || rm -f "$pending"
fi
[ -n "$preview" ] || [ "$os" = Darwin ] || link_command fleet

[ -z "$install_only" ] || exit 0

if [ -n "$preview" ]; then
  [ "$os" = Darwin ] || say "This is a preview, so Hedge did not copy or stop the setup from before the rename. Without --dry-run, get.sh stops each piece of Fleet named below before it applies."
  if [ "$os" = Darwin ] || [ "${launcher##*/}" != hedge ]; then :
  elif grep -qF 'retire-fleet [--dry-run]' "$engine_dir/src/cli.ts"; then sh "$launcher" retire-fleet --dry-run || exit $?
  else say "The engine at $ref cannot list Fleet without stopping it, so this preview does not name what still runs."
  fi
  if [ -z "$profile" ]; then
    say "A preview without --profile runs no setup. Run get.sh without --dry-run to set up, or add --profile <dir> to preview the apply."
    exit 0
  fi
fi
if [ -n "$profile" ]; then
  sh "$launcher" apply --profile "$profile" "$@" || exit $?
  [ -n "$preview" ] || rm -f "$pending"
  exit 0
fi
if [ "$os" != Darwin ] && [ -e "$pending" ] && [ $# -eq 0 ]; then
  sh "$launcher" apply || exit $?
  rm -f "$pending"
  exit 0
fi
if [ ! -t 0 ] && (: </dev/tty) 2>/dev/null; then
  exec sh "$launcher" setup "$@" </dev/tty
fi
exec sh "$launcher" setup "$@"
