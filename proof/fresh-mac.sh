#!/bin/sh
# Fresh-Mac proof. Runs the one-liner the way a newcomer on a Mac does, as the
# logged-in user of this Mac with a new, empty HOME, so its LaunchAgents load
# in the user's real GUI session. It checks the result, prints PASS or FAIL per
# check as it goes, boots out the launchd jobs it loaded, and removes its work
# folder. Run it on a throwaway Mac with a GUI login, such as GitHub's macos-26
# runner, as that user and without sudo.
#
#   HEDGE_PROOF_ENGINE=<git repo> [HEDGE_PROOF_COMMIT=<sha>] sh proof/fresh-mac.sh
#
# It serves get.sh and the engine from HEDGE_PROOF_ENGINE at HEDGE_PROOF_COMMIT
# (the repo's HEAD by default), and fails when Hedge installs another commit.
set -eu

source_engine=${HEDGE_PROOF_ENGINE:-}
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
setup_flags="--non-interactive --preset everyday --plan both"
uid=$(id -u)
domain="gui/$uid"
base_path=/usr/bin:/bin:/usr/sbin:/sbin

say() { printf '\n== %s\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die() { printf 'proof: %s\n' "$*" >&2; exit 2; }

[ "$(uname -s)" = Darwin ] || die "this proof runs on macOS."
[ "$uid" -ne 0 ] || die "run this as the logged-in user, without sudo."
[ -n "$source_engine" ] || die "set HEDGE_PROOF_ENGINE to a Git repo of the engine."
for tool in curl git shasum ditto launchctl; do command -v "$tool" >/dev/null 2>&1 || die "$tool is missing."; done
hedge_labels() { launchctl print "$domain" 2>/dev/null | sed '/disabled services = {/,/^[[:space:]]*}/d' | grep -o 'dev[.]hedge[.][A-Za-z0-9._-]*' | sort -u || true; }
hedge_switches() { listed=$(launchctl print-disabled "$domain" 2>/dev/null) || return 1; printf '%s\n' "$listed" | grep -E '"dev[.]hedge[.][A-Za-z0-9._-]*" =>' | LC_ALL=C sort || true; }
launchctl print "$domain" >/dev/null 2>&1 || die "launchd has no GUI domain $domain, so no LaunchAgent can load. Run this in a logged-in GUI session."
commit=$(git -c safe.directory='*' -C "$source_engine" rev-parse HEAD)
expected=${HEDGE_PROOF_COMMIT:-$commit}
[ "$commit" = "$expected" ] || die "HEDGE_PROOF_ENGINE is at $commit, not at HEDGE_PROOF_COMMIT $expected."
taken=$(hedge_labels)
[ -z "$taken" ] || die "launchd runs Hedge jobs already ($(printf '%s' "$taken" | tr '\n' ' ')), so the proof could not tell its own jobs apart. Run it on a Mac without Hedge."
switches=$(hedge_switches) || die "launchctl print-disabled $domain failed, so the proof cannot tell whether launchd turned Hedge's labels off."
turned_off=$(printf '%s\n' "$switches" | grep -E '=> (disabled|true)' | grep -o 'dev[.]hedge[.][A-Za-z0-9._-]*' | sort -u || true)
[ -z "$turned_off" ] || die "launchd has Hedge jobs turned off ($(printf '%s' "$turned_off" | tr '\n' ' ')), so the proof's jobs under those labels could not load. Run it on a Mac without Hedge, or turn each one on with launchctl enable $domain/<label>."

work=$(mktemp -d "${TMPDIR:-/tmp}/hedge-mac-proof.XXXXXX")
work=$(CDPATH='' cd -- "$work" && pwd -P)
github="$work/github"
fails="$work/fails"
: >"$fails"
homes=

pass() { printf 'PASS %s: %s\n' "$1" "$2"; }
fail() {
  printf 'FAIL %s: %s\n' "$1" "$2"
  printf '%s: %s\n' "$1" "$2" >>"$fails"
}

proof_labels() {
  for home in $homes; do
    for plist in "$home"/Library/LaunchAgents/dev.hedge.*.plist; do [ -e "$plist" ] && basename "$plist" .plist; done
  done | sort -u
}

release_launchd() {
  for label in $(proof_labels); do
    launchctl bootout "$domain/$label" >/dev/null 2>&1 || :
    if launchctl print "$domain/$label" >/dev/null 2>&1; then note "launchd still runs $label"; else note "booted out $label"; fi
  done
}

failure_report() {
  say "Failure report"
  sed 's/^/FAIL /' "$fails"
  for home in $homes; do
    for log in "$home"/.local/state/hedge/jobs/*.log "$home"/.local/state/hedge/logs/*; do
      [ -f "$log" ] || continue
      note "${log#"$work"/}:"
      tail -n 20 "$log" | sed 's/^/     /'
    done
  done
  for label in $(proof_labels); do
    note "launchctl print $domain/$label:"
    launchctl print "$domain/$label" 2>&1 | grep -E 'state|runs|last exit|program|path' | sed 's/^/     /' || true
  done
}

cleanup() {
  code=$?
  set +e
  trap '' HUP INT TERM
  [ ! -s "$fails" ] || failure_report
  say "Cleanup"
  release_launchd
  if [ -n "$(hedge_labels)" ]; then
    note "launchd still runs a Hedge job, so the proof keeps $work"
    [ "$code" -ne 0 ] || code=1
  else
    chmod -R u+w "$work" 2>/dev/null
    rm -rf "$work"
    note "removed $work"
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

in_home() {
  home=$1
  shift
  set -f
  env -i HOME="$home" HEDGE_ACCOUNT_HOME="$home" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/zsh LANG=en_US.UTF-8 TERM=dumb TMPDIR="$work/tmp/" \
    PATH="$home/.proof/bin:$base_path" GIT_CONFIG_SYSTEM="$work/gitconfig" HEDGE_ENGINE_REPO="file://$engine_git" \
    "$@" </dev/null
  status=$?
  set +f
  return "$status"
}

logged() {
  log=$1
  shift
  set +e
  { "$@"; echo "$?" >"$log.code"; } 2>&1 | tee "$log" >&2
  set -e
  cat "$log.code"
}

fresh_home() {
  name=$1
  home="$work/home-$name"
  release_launchd
  mkdir -p "$home/.proof/bin" "$home/.ssh"
  chmod 700 "$home/.ssh"
  app_launcher "$home"
  homes="$homes $home"
  note "a new, empty home $home"
}

sign_in() {
  home=$1
  sed -e "s|__STATE__|$github|" -e "s|__ENGINE_GIT__|$engine_git|" "$here/sandbox-gh.sh" >"$home/.proof/bin/gh.new"
  chmod 755 "$home/.proof/bin/gh.new"
  mv -f "$home/.proof/bin/gh.new" "$home/.proof/bin/gh"
  if [ -e "$home/.local/bin/gh" ]; then
    mkdir -p "$home/.proof/real"
    mv "$home/.local/bin/gh" "$home/.proof/real/gh"
    note "moved the gh get.sh installed to ~/.proof/real/gh"
  fi
  note "installed the sandbox gh at ~/.proof/bin/gh: signed in as hedge-proof"
}

open_needs() { sed -n '/needs these answers and sign-ins/,$p' "$1" | sed 1d | grep -v '^$' || true; }

only_signins() {
  needs=$(open_needs "$1")
  [ -n "$needs" ] && ! printf '%s\n' "$needs" | grep -v -q -E '^  Sign in to '
}

home_files() {
  find . \( -path ./.proof -o -path ./.cache -o -path ./.bun -o -path ./.npm -o -path ./.t3 -o -path ./Library/Caches -o -path ./Library/Logs \
    -o -path ./.local/share/hedge/sources -o -path ./.local/share/hedge/engine/.git -o -path ./.local/state/hedge/logs \
    -o -path ./.local/share/hedge/profile/.git/FETCH_HEAD -o -path ./.local/share/hedge/profile/.git/ORIG_HEAD \
    -o -path ./.local/share/hedge/profile/.git/logs -o -path ./.local/share/hedge/profile/.git/refs/remotes/origin/HEAD \
    -o -path './.local/state/hedge/jobs/*.log' -o -path ./.local/state/hedge/worktree-prune.last -o -path './.local/state/hedge/worktree-sightings.json*' \
    -o -path ./.local/share/claude -o -path ./.claude/statsig -o -path ./.claude/todos -o -path ./.codex/tmp \) -prune \
    -o "$@"
}

snapshot() {
  home=$1
  (
    cd "$home"
    home_files \( -type f -o -type l -o -type d \) -exec stat -f '%Lp %HT %N %Y' {} + | LC_ALL=C sort
    home_files -type f -print0 | xargs -0 shasum -a 256 | LC_ALL=C sort -k 2
  )
  for plist in "$home"/Library/LaunchAgents/dev.hedge.*.plist; do
    [ -e "$plist" ] || continue
    label=$(basename "$plist" .plist)
    if launchctl print "$domain/$label" >/dev/null 2>&1; then echo "launchd $label loaded"; else echo "launchd $label absent"; fi
  done
}

check_marker() {
  home=$1
  when=$2
  label=
  for id in worktree-prune source-refresh usage-flush; do
    [ ! -e "$home/Library/LaunchAgents/dev.hedge.$id.plist" ] || { label=dev.hedge.$id; break; }
  done
  [ -n "$label" ] || label=$(proof_labels | head -n 1)
  if [ -z "$label" ]; then
    fail "launchd job $when" "Hedge wrote no LaunchAgent"
    return
  fi
  marker="$home/.local/state/hedge/jobs/${label#dev.hedge.}.log"
  set +e
  ran=$(sh "$here/launchd-run.sh" "$domain" "$label" "$marker")
  ran_code=$?
  set -e
  if [ "$ran_code" = 0 ]; then
    pass "launchd job $when" "$ran, and it wrote its marker ~/${marker#"$home"/}"
  else
    fail "launchd job $when" "$(printf '%s\n' "$ran" | head -n 1)"
    printf '%s\n' "$ran" | sed 1d
  fi
  [ ! -s "$marker" ] || { note "what the job wrote under launchd, with the runner's own home folder:"; tail -n 5 "$marker" | sed 's/^/     /'; }
  launcher="$home/.local/state/hedge/jobs/${label#dev.hedge.}.sh"
  rm -f "$marker"
  set +e
  in_home "$home" /bin/sh "$launcher"
  code=$?
  set -e
  [ ! -s "$marker" ] || { note "what the same launcher wrote with the proof's home:"; tail -n 5 "$marker" | sed 's/^/     /'; }
  if [ "$code" = 0 ]; then pass "job in its home $when" "the launcher of $label exits 0 with the proof's home"; else fail "job in its home $when" "the launcher of $label exits $code with the proof's home"; fi
}

check_commit() {
  home=$1
  installed=$(git -c safe.directory='*' -C "$home/.local/share/hedge/engine" rev-parse HEAD 2>/dev/null || echo none)
  if [ "$installed" = "$expected" ]; then pass "tested commit" "Hedge installed $expected"; else fail "tested commit" "Hedge installed $installed, not $expected"; fi
}

check_login_shell() {
  home=$1
  found=$(env -i HOME="$home" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/zsh TERM=dumb PATH="$base_path" /bin/zsh -lc 'command -v hedge' 2>/dev/null || true)
  note "a fresh /bin/zsh -lc finds hedge at: ${found:-nothing}"
  if [ "$found" = "$home/.local/bin/hedge" ] && env -i HOME="$home" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/zsh TERM=dumb PATH="$base_path" /bin/zsh -lc 'hedge --help' >/dev/null 2>&1; then
    pass "login shell" "a fresh /bin/zsh -lc, without the installer's PATH, runs hedge from ~/.local/bin"
  else
    fail "login shell" "a fresh /bin/zsh -lc does not run ~/.local/bin/hedge"
  fi
}

check_launch_agents() {
  home=$1
  agents=$(snapshot "$home" | grep '^launchd ' || true)
  printf '%s\n' "$agents" | sed '/^$/d; s/^/   /'
  if [ -z "$agents" ]; then fail "launch agents" "Hedge wrote no LaunchAgent"
  elif printf '%s\n' "$agents" | grep -q ' absent$'; then fail "launch agents" "a LaunchAgent Hedge wrote is not loaded in $domain"
  else pass "launch agents" "every LaunchAgent Hedge wrote is loaded in $domain"
  fi
}

app_launcher() {
  mkdir -p "$1/.t3/bin"
  cat >"$1/.t3/bin/t3" <<'EOF'
#!/bin/sh
echo "app launcher: ~/.t3/bin/t3 $* T3CODE_HOME=${T3CODE_HOME:-unset} dev server: ${VITE_DEV_SERVER_URL:-none} in $(pwd)" >>"$HOME/.proof/t3-calls"
if [ -n "${VITE_DEV_SERVER_URL:-}" ]; then state=dev; else state=userdata; fi
[ -z "${T3CODE_HOME:-}" ] || mkdir -p "$T3CODE_HOME/$state"
case "${1:-}" in
  --version) echo "t3 0.0.0 (hedge-proof stand-in for the T3 Code app's launcher)" ;;
  *) echo "hedge-proof stand-in launcher: $* is not part of the proof" >&2; exit 1 ;;
esac
EOF
  chmod 755 "$1/.t3/bin/t3"
}

without_t3() {
  rm -rf "$home/.t3"
  ln -s "$installed/.proof/real/gh" "$home/.proof/bin/gh"
  app_path="$home/.proof/bin:$installed/.bun/bin:$base_path"
  on_path=$(in_home "$home" env PATH="$app_path" /bin/sh -c 'command -v t3' || true)
  [ -z "$on_path" ] || fail "$1" "the check's PATH has a t3 at $on_path"
  note "\$ hedge setup $setup_flags, with no t3 on PATH and no ~/.t3"
}

setup_here() { logged "$work/$1" in_home "$home" env PATH="$app_path" /bin/sh -c "'$installed/.local/bin/hedge' setup $setup_flags"; }

check_installed_tools() {
  home=$1
  for dir in .local/bin .bun/bin; do
    names=
    for file in "$home/$dir"/*; do [ -e "$file" ] && names="$names ${file##*/}"; done
    note "get.sh installed into ~/$dir:${names:- nothing}"
  done
  note "the PATH line in ~/.zprofile: $(cat "$home/.zprofile" 2>/dev/null || echo none)"
  pinned=$(sed -n 's/^gh_mac_version=//p' "$work/get.sh")
  gh_line=$(in_home "$home" "$home/.local/bin/gh" --version 2>&1 | head -n 1 || true)
  note "the installed gh says: ${gh_line:-nothing}"
  case "$gh_line" in
    "gh version $pinned "*) pass "gh install" "get.sh installed gh $pinned from the release into ~/.local/bin, and setup's signed-out stop came from it" ;;
    *) fail "gh install" "expected gh $pinned in ~/.local/bin, got: ${gh_line:-no gh}" ;;
  esac
  bun_line=$(in_home "$home" "$home/.bun/bin/bun" --version 2>&1 | head -n 1 || true)
  pinned_bun=$(sed -n 's/^bun_version=//p' "$work/get.sh")
  if [ "$bun_line" = "$pinned_bun" ]; then pass "bun install" "get.sh installed Bun $pinned_bun into ~/.bun/bin"; else fail "bun install" "expected Bun $pinned_bun in ~/.bun/bin, got: ${bun_line:-no bun}"; fi
}

check_t3_app() {
  installed="$work/home-main"
  fresh_home t3-app-none
  without_t3 "no t3 app"
  code=$(setup_here t3-app-none)
  note "exit $code"
  if [ "$code" != 0 ] && grep -q "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once" "$work/t3-app-none" && [ ! -e "$home/.local/bin/t3" ] && [ ! -L "$home/.local/bin/t3" ] && [ ! -e "$home/.t3" ] && [ ! -L "$home/.t3" ]; then
    pass "no t3 app" "setup stopped at its first step and said to open the T3 Code app once (exit $code), and installed no t3"
  else
    fail "no t3 app" "expected setup to stop with the line to open the T3 Code app once and install no t3, got exit $code"
  fi
}

check_app_t3() {
  home="$work/home-main"
  path="$home/.local/bin:$home/.bun/bin:$home/.proof/bin:$base_path"
  elsewhere="$work/elsewhere-t3"
  : >"$home/.proof/t3-calls"
  on_path=$(in_home "$home" env PATH="$path" /bin/sh -c 'command -v t3' || true)
  note "the stand-in for the app's launcher at ~/.t3/bin/t3 writes each call to ~/.proof/t3-calls, with the T3 home and dev server it gets; t3 on PATH: ${on_path:-none}"
  note "\$ T3CODE_HOME=$elsewhere VITE_DEV_SERVER_URL=http://127.0.0.1:5733 hedge triage --print"
  code=$(logged "$work/triage" in_home "$home" env PATH="$path" T3CODE_HOME="$elsewhere" VITE_DEV_SERVER_URL=http://127.0.0.1:5733 "$home/.local/bin/hedge" triage --print)
  note "exit $code"
  sed 's/^/   called /' "$home/.proof/t3-calls"
  pinned=" T3CODE_HOME=$home/.t3 dev server: none in /"
  if [ "$code" = 0 ] && [ -z "$on_path" ] && grep -q -F -- "- T3 Code: t3 0.0.0 (hedge-proof stand-in for the T3 Code app's launcher)" "$work/triage" \
    && grep -q -F -x -- "app launcher: ~/.t3/bin/t3 --version$pinned" "$home/.proof/t3-calls" && ! grep -q -v -F -- "$pinned" "$home/.proof/t3-calls" && [ ! -e "$elsewhere" ]; then
    pass "app t3 home" "with no t3 on PATH and another T3 home and dev server in the session, hedge triage ran the app's ~/.t3/bin/t3 from /, with T3CODE_HOME=~/.t3 and no dev server on every call, and the other T3 home stayed absent"
  else
    fail "app t3 home" "expected hedge triage to exit 0 and name the app's t3, with every call of ~/.t3/bin/t3 from /, with T3CODE_HOME=~/.t3 and no dev server, and no other T3 home; got exit $code"
  fi
}

untrusted_app_t3() {
  mode=$1
  below=$2
  shown='~'/$below
  log="$work/triage-untrusted-$mode"
  target="$home/$below"
  : >"$home/.proof/t3-calls"
  chmod "$mode" "$target"
  note "\$ chmod $mode $shown; hedge triage --print"
  code=$(logged "$log" in_home "$home" env PATH="$path" "$home/.local/bin/hedge" triage --print)
  chmod go-w "$target"
  note "exit $code"
  fresh="open the T3 Code app once, so it writes a fresh t3 command."
  if [ "$below" = .t3/bin/t3 ]; then
    fix="Delete ~/.t3/bin/t3 and $fresh"
    refusal="- T3 Code: Hedge runs no ~/.t3/bin/t3, because other accounts can write it and could have changed it. $fix"
  else
    fix="Make $shown writable only by you, such as with chmod go-w $shown, then delete ~/.t3/bin/t3 and $fresh"
    refusal="- T3 Code: Hedge runs no ~/.t3/bin/t3, because other accounts can write $shown and could have changed ~/.t3/bin/t3. $fix"
  fi
  if [ "$code" = 0 ] && grep -q -F -x -- "$refusal" "$log" && [ ! -s "$home/.proof/t3-calls" ]; then
    pass "untrusted app t3: $shown" "with $shown writable by other accounts, hedge triage named it, said: $fix, and ran no ~/.t3/bin/t3"
  else
    fail "untrusted app t3: $shown" "expected hedge triage to exit 0, name $shown, say: $fix, and run no ~/.t3/bin/t3; got exit $code"
  fi
}

check_untrusted_app_t3() {
  home="$work/home-main"
  path="$home/.local/bin:$home/.bun/bin:$home/.proof/bin:$base_path"
  untrusted_app_t3 g+w .t3/bin
  untrusted_app_t3 o+w .t3/bin/t3
}

check_update_track() {
  home="$work/home-main"
  path="$home/.local/bin:$home/.bun/bin:$home/.proof/bin:$base_path"
  app_launcher "$home"
  cat >"$home/.proof/bin/t3" <<'EOF'
#!/bin/sh
echo "on PATH: t3 $*" >>"$HOME/.proof/t3-calls"
echo "hedge-proof stand-in t3: $* is not part of the proof" >&2
exit 1
EOF
  chmod 755 "$home/.proof/bin/t3"
  : >"$home/.proof/t3-calls"
  note "a stand-in t3 on PATH and one for the app's launcher at ~/.t3/bin/t3, both writing each call to ~/.proof/t3-calls"
  note "\$ hedge agent-update, the command of the nightly agent-update job"
  code=$(logged "$work/agent-update" in_home "$home" env PATH="$path" "$home/.local/bin/hedge" agent-update)
  note "exit $code"
  if grep -q 'T3 Code: on a Mac the T3 Code app updates itself, so Hedge skips it.' "$work/agent-update" && [ ! -s "$home/.proof/t3-calls" ]; then
    pass "nightly job" "hedge agent-update said the T3 Code app updates itself and ran neither t3"
  else
    sed 's/^/   called /' "$home/.proof/t3-calls"
    fail "nightly job" "expected hedge agent-update to say the T3 Code app updates itself and to run no t3"
  fi
  desktop="$home/.t3/userdata/desktop-settings.json"
  record="$home/.config/hedge/t3-settings.json"
  settings="$home/.t3/userdata/settings.json"
  if [ ! -e "$desktop" ]; then
    pass "no app track write" "setup and its reruns wrote no ~/.t3/userdata/desktop-settings.json"
  else
    note "desktop-settings.json after setup: $(cat "$desktop")"
    fail "no app track write" "setup wrote ~/.t3/userdata/desktop-settings.json"
  fi
  mkdir -p "$home/.t3/userdata" "$home/.config/hedge"
  printf '%s\n' '{"updateChannel":"nightly","updateChannelConfiguredByUser":false}' >"$desktop"
  [ -e "$record" ] || printf '{}\n' >"$record"
  in_home "$home" env PATH="$path" bun -e 'const file = process.argv[1]; const record = JSON.parse(await Bun.file(file).text()); record[".t3/userdata/desktop-settings.json"] = [{ path: ["updateChannel"], value: "nightly", pack: "engine" }, { path: ["updateChannelConfiguredByUser"], value: true, pack: "engine" }]; await Bun.write(file, JSON.stringify(record, null, 2) + "\n");' "$record"
  note "a Mac from before this change: the nightly track Hedge set, a user choice it no longer matches, and Hedge's record still owning both"
  before=$(shasum -a 256 <"$desktop")
  note "\$ hedge apply"
  code=$(logged "$work/apply-track" in_home "$home" env PATH="$path" "$home/.local/bin/hedge" apply)
  note "exit $code"
  if [ -f "$record" ]; then note "Hedge's record now: $(tr -d ' \n' <"$record")"; else note "Hedge's record is gone"; fi
  if [ "$code" = 0 ] && [ "$(shasum -a 256 <"$desktop")" = "$before" ] && ! grep -q 'desktop-settings' "$work/apply-track"; then
    pass "app update track" "hedge apply exited 0 and left the app's track as it was"
  else
    note "desktop-settings.json now: $(cat "$desktop")"
    fail "app update track" "expected hedge apply to exit 0 and leave desktop-settings.json as it was, got exit $code"
  fi
  note "\$ hedge apply --adopt .t3/userdata/desktop-settings.json"
  code=$(logged "$work/adopt-track" in_home "$home" env PATH="$path" "$home/.local/bin/hedge" apply --adopt .t3/userdata/desktop-settings.json)
  note "exit $code"
  if [ "$code" = 1 ] && grep -q 'nothing to adopt at .t3/userdata/desktop-settings.json: no part of your profile writes it' "$work/adopt-track" && [ "$(shasum -a 256 <"$desktop")" = "$before" ]; then
    pass "adopt app track" "hedge apply refused to adopt desktop-settings.json (exit $code) and left it as it was"
  else
    fail "adopt app track" "expected hedge apply --adopt to refuse desktop-settings.json with exit 1 and leave it as it was, got exit $code"
  fi
  key_state() {
    set +e
    in_home "$home" env PATH="$path" bun -e 'let settings; try { settings = JSON.parse(await Bun.file(process.argv[1]).text()); } catch { process.exit(2); } if (settings === null || typeof settings !== "object" || Array.isArray(settings)) process.exit(2); process.exit("defaultThreadEnvMode" in settings ? 0 : 1);' "$settings" >/dev/null 2>&1
    state=$?
    set -e
    case $state in 0) echo present ;; 1) echo absent ;; *) echo unreadable ;; esac
  }
  had=$(key_state)
  note "\$ hedge packs --workflows t3-tuned=off, which drops defaultThreadEnvMode from the profile"
  code=$(logged "$work/drop-tuned" in_home "$home" env PATH="$path" "$home/.local/bin/hedge" packs --workflows t3-tuned=off)
  note "exit $code"
  note "settings.json now: $(tr -d ' \n' <"$settings" 2>/dev/null || echo missing)"
  now=$(key_state)
  if [ "$had" = present ] && [ "$code" = 0 ] && [ "$now" = absent ] && [ "$(shasum -a 256 <"$desktop")" = "$before" ]; then
    pass "settings kept after the migration" "after the apply over the old record, Hedge still owned settings.json: turning t3-tuned off removed defaultThreadEnvMode, and the app's track stayed"
  else
    fail "settings kept after the migration" "expected defaultThreadEnvMode in settings.json before, and hedge packs --workflows t3-tuned=off to exit 0 and remove it while the app's track stayed, got the key $had before, exit $code, and the key $now after"
  fi
}

claude_stand_in() {
  cat >"$1/.proof/bin/claude" <<'EOF'
#!/bin/sh
case "$*" in
  --version) echo "2.1.0 (Claude Code)" ;;
  "auth status") echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}' ;;
  "-p ok") echo ok ;;
  *) echo "hedge-proof stand-in claude: $* is not part of the proof" >&2; exit 1 ;;
esac
EOF
  chmod 755 "$1/.proof/bin/claude"
  note "installed a stand-in claude at ~/.proof/bin/claude: signed in, and it answers a request"
}

check_first_run() {
  fresh_home first-run
  sign_in "$home"
  claude_stand_in "$home"
  accounts="$github/remotes"
  mv "$accounts/hedge-proof" "$accounts/hedge-proof.main"
  mkdir "$accounts/hedge-proof"
  note "the sandbox account has no profile repo yet, and no codex is on the PATH"
  first_run="curl -fsSL file://$work/get.sh | sh -s -- -- --non-interactive --preset everyday"
  note "\$ $first_run"
  code=$(logged "$work/first-run" in_home "$home" sh -c "$first_run")
  note "exit $code"
  plan=$(git --git-dir="$accounts/hedge-proof/hedge-proof-hedge.git" show main:hedge.json 2>/dev/null | sed -n 's/^ *"plan": "\([a-z]*\)",\{0,1\}$/\1/p' || true)
  mv "$accounts/hedge-proof" "$accounts/hedge-proof.first-run"
  mv "$accounts/hedge-proof.main" "$accounts/hedge-proof"
  if [ "$code" = 0 ]; then pass "first run" "setup without --plan ran to its done screen"; else fail "first run" "expected setup without --plan to end with exit 0, got exit $code: $(open_needs "$work/first-run" | tr '\n' '|')"; fi
  chatgpt="no ChatGPT sign-in"
  ! grep -q 'Sign in to ChatGPT' "$work/first-run" || chatgpt="a ChatGPT sign-in"
  if [ "$plan" = claude ] && [ "$chatgpt" = "no ChatGPT sign-in" ]; then pass "plan default" "without codex, the pushed profile says plan claude, and setup asked no ChatGPT sign-in"; else fail "plan default" "expected plan claude and no ChatGPT sign-in, got plan ${plan:-none} and $chatgpt"; fi
  prompt="a /build prompt"
  grep -q -F -x '  /build Look around this repo and suggest three small improvements. When I pick one, make it on a branch and open a draft pull request for me to review.' "$work/first-run" || prompt="no /build prompt"
  skill="the build skill"
  { [ -f "$home/.claude/skills/build/SKILL.md" ] && [ -r "$home/.claude/skills/build/SKILL.md" ]; } || skill="no readable ~/.claude/skills/build/SKILL.md"
  if [ "$prompt" = "a /build prompt" ] && [ "$skill" = "the build skill" ]; then pass "first prompt" "the done screen gives the /build prompt, and Claude Code has the build skill"; else fail "first prompt" "expected a /build prompt and the build skill, got $prompt and $skill"; fi
}

say "Hedge fresh-Mac proof"
note "work folder $work"
note "tested commit $expected"
note "macOS $(sw_vers -productVersion 2>/dev/null || echo unknown), $(uname -m), $(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo 'unknown chip')"
note "GUI domain $domain: $(launchctl print "$domain" 2>/dev/null | sed -n 's/^[[:space:]]*type = //p' | head -n 1) session"
note "developer tools: $(xcode-select -p 2>/dev/null || echo none)"
say "Tool inventory"
for tool in gh bun git curl claude codex t3 brew node python3; do
  note "$tool: on the runner's PATH $(command -v "$tool" || echo none); on the proof's PATH $(PATH=$base_path command -v "$tool" || echo none)"
done
[ -z "$(PATH=$base_path command -v gh)" ] || die "the proof's PATH holds a gh, so get.sh would not install its own."
note "the proof's PATH has no gh, so get.sh installs gh from its pinned release"
say "What get.sh reads to pick the builds"
note "uname -m: $(uname -m)"
for name in sysctl.proc_translated hw.optional.arm64 hedge.proof.unknown; do
  set +e
  value=$(sysctl -n "$name" 2>"$work/sysctl.err")
  code=$?
  set -e
  note "sysctl -n $name: exit $code, out '${value}', err '$(cat "$work/sysctl.err")'"
done
developer=$(xcode-select -p 2>/dev/null || true)
note "\$(xcode-select -p)/usr/bin/git --version: $([ -n "$developer" ] && "$developer/usr/bin/git" --version 2>&1 || echo 'no developer folder')"

mkdir -p "$github/remotes/hedge-proof" "$work/tmp"
for file in calls.log keys-authentication keys-signing; do : >"$github/$file"; done
git config --file "$work/gitconfig" "url.file://$github/remotes/hedge-proof/.insteadOf" https://github.com/hedge-proof/
git config --file "$work/gitconfig" safe.directory '*'
git config --file "$work/gitconfig" credential.helper ''
engine_git="$work/engine.git"
git -c safe.directory='*' clone -q --bare --no-local "$source_engine" "$engine_git"
git --git-dir="$engine_git" update-ref refs/heads/main "$expected"
git --git-dir="$engine_git" show "main:get.sh" >"$work/get.sh"
oneliner="curl -fsSL file://$work/get.sh | sh -s -- -- $setup_flags"

say "A newcomer runs the one-liner, signed out of GitHub"
fresh_home main
note "\$ $oneliner"
code=$(logged "$work/run1" in_home "$home" sh -c "$oneliner")
note "exit $code"
if [ "$code" = 2 ] && grep -q '^  Sign in to GitHub: ' "$work/run1"; then
  pass "signed-out stop" "get.sh installed the basics, and setup stopped at the GitHub sign-in with its instruction (exit 2)"
else
  fail "signed-out stop" "expected setup to stop at the GitHub sign-in with exit 2, got exit $code"
fi
check_commit "$home"
check_installed_tools "$home"

say "The newcomer signs in to GitHub (the sandbox account) and runs the one-liner again"
sign_in "$home"
note "\$ $oneliner"
code=$(logged "$work/run2" in_home "$home" sh -c "$oneliner")
note "exit $code"
if [ "$code" = 2 ] && only_signins "$work/run2" && open_needs "$work/run2" | grep -q '^  Sign in to Claude'; then
  pass "setup" "setup made the profile, applied it, and stopped at the Claude sign-in: $(open_needs "$work/run2" | sed 's/:.*//; s/^  //' | tr '\n' ',' | sed 's/,$//')"
else
  fail "setup" "expected exit 2 with only sign-ins open, the Claude sign-in among them, got exit $code: $(open_needs "$work/run2" | tr '\n' '|')"
fi
if [ -d "$github/remotes/hedge-proof/hedge-proof-hedge.git" ]; then note "setup created the profile repo hedge-proof/hedge-proof-hedge (a local bare repo)"; else fail "profile repo" "setup did not create the profile repo"; fi

say "Checks"
installed_path="$home/.local/bin:$home/.bun/bin:$home/.proof/bin:$base_path"
for tool in bun gh claude codex; do
  where=$(in_home "$home" env PATH="$installed_path" /bin/sh -c "command -v $tool" || true)
  note "$tool: ${where:-none}${where:+: $(in_home "$home" env PATH="$installed_path" "$where" --version 2>&1 | head -n 1)}"
done
check_commit "$home"
check_launch_agents "$home"
check_login_shell "$home"
check_marker "$home" "before the rerun"

say "The one-liner again"
snapshot "$home" >"$work/before"
hedge_switches >"$work/switches-before" || die "launchctl print-disabled $domain failed before the rerun."
note "managed files, without the engine, the profile's Git objects, and the Codex release:"
grep -v -E '^(launchd |[0-9a-f]{64} )' "$work/before" | grep -v -E '[.]/[.]local/share/hedge/(engine|codex/releases|profile/[.]git/objects)/' | sed 's/^/     /'
code=$(logged "$work/run3" in_home "$home" sh -c "$oneliner")
note "exit $code"
snapshot "$home" >"$work/after"
hedge_switches >"$work/switches-after" || die "launchctl print-disabled $domain failed after the rerun."
if [ "$code" != 2 ] || ! only_signins "$work/run3"; then
  fail "rerun" "expected exit 2 with only sign-ins open, got exit $code: $(open_needs "$work/run3" | tr '\n' '|')"
elif cmp -s "$work/before" "$work/after" && cmp -s "$work/switches-before" "$work/switches-after" && ! grep -q -E '^(create|replace|remove) ' "$work/run3"; then
  pass "rerun" "exit 2 with only sign-ins open, and the managed files, loaded LaunchAgents and launchd switches stayed as they were"
else
  grep -E '^(create|replace|remove) ' "$work/run3" | sed 's/^/   change: /' || true
  diff "$work/before" "$work/after" | sed 's/^/   diff: /' || true
  diff "$work/switches-before" "$work/switches-after" | sed 's/^/   switch: /' || true
  fail "rerun" "the rerun changed the managed files, the LaunchAgents or the launchd switches"
fi
check_launch_agents "$home"
check_marker "$home" "after the rerun"

say "The one-liner on a Mac that ran Fleet, over Hedge's loaded jobs"
mkdir "$home/.config/fleet"
plain="curl -fsSL file://$work/get.sh | sh"
note "made ~/.config/fleet, a folder of an earlier Fleet"
note "\$ $plain"
snapshot "$home" >"$work/before-fleet"
hedge_switches >"$work/switches-before-fleet" || die "launchctl print-disabled $domain failed before the run on a Mac that ran Fleet."
code=$(logged "$work/run4" in_home "$home" sh -c "$plain")
note "exit $code"
snapshot "$home" >"$work/after-fleet"
hedge_switches >"$work/switches-after-fleet" || die "launchctl print-disabled $domain failed after the run on a Mac that ran Fleet."
rmdir "$home/.config/fleet"
if [ "$code" = 1 ] && grep -q 'Hedge does not move an earlier Fleet on a Mac yet' "$work/run4" && cmp -s "$work/before-fleet" "$work/after-fleet" && cmp -s "$work/switches-before-fleet" "$work/switches-after-fleet"; then
  pass "Fleet stop" "exit 1 with the Fleet stop, and Hedge's files, loaded LaunchAgents and launchd switches stayed as they were"
else
  diff "$work/before-fleet" "$work/after-fleet" | sed 's/^/   diff: /' || true
  diff "$work/switches-before-fleet" "$work/switches-after-fleet" | sed 's/^/   switch: /' || true
  fail "Fleet stop" "expected exit 1 with the Fleet stop and nothing changed, got exit $code"
fi
check_launch_agents "$home"

say "Hedge runs the T3 Code app's own t3 in this home"
check_app_t3

say "Hedge runs no T3 Code launcher that other accounts can change"
check_untrusted_app_t3

say "The T3 Code app keeps its own update track"
check_update_track

say "Reserved checks"
check_t3_app
check_first_run

say "The sandbox gh calls"
sed 's/^/   /' "$github/calls.log"

say "Result"
if [ -s "$fails" ]; then
  sed 's/^/FAIL /' "$fails"
  exit 1
fi
echo "PASS every check"
