#!/bin/sh
# Ubuntu 24.04 lets AppArmor strip the capabilities of an unprivileged user
# namespace, so Codex's bundled bwrap cannot start a sandboxed command. Codex
# prefers a bwrap on PATH, and Ubuntu has an AppArmor profile for that one:
# https://developers.openai.com/codex/concepts/sandboxing#prerequisites
set -eu
root=${HEDGE_SYSTEM_ROOT:-}
profile=$root/etc/apparmor.d/bwrap-userns-restrict

# A container shows the host's setting but not its AppArmor files, and nothing inside it can load a profile.
restricted() {
  [ "$(cat "$root/proc/sys/kernel/apparmor_restrict_unprivileged_userns" 2>/dev/null)" = 1 ] && [ -d "$root/sys/kernel/security/apparmor" ]
}

if [ "${1:-}" = --check ]; then
  # sudo leaves ~/.local/bin off PATH.
  codex=$(command -v codex) || codex=$HOME/.local/bin/codex
  { [ -x "$codex" ] && restricted; } || exit 0
  # Inside Codex's sandbox the sandbox works, and a second one cannot start in it.
  [ -z "${CODEX_SANDBOX_NETWORK_DISABLED:-}" ] || exit 0
  case $codex in /*) ;; *) codex=$PWD/$codex ;; esac
  # Codex skips a bwrap below the current directory, except below /.
  cd /
  status=0
  # A child can outlive the limit, because not every timeout kills the group. It would hold a pipe open, but not a file.
  log=$(mktemp) || exit 4
  exec 3>"$log"
  exec 4<"$log"
  rm "$log"
  timeout -s KILL 20 "$codex" sandbox -P :read-only -- true >&3 2>&1 || status=$?
  out=$(cat <&4)
  [ "$status" != 0 ] || { echo "codex-sandbox: Codex starts a sandboxed command."; exit 0; }
  printf '%s\n' "${out:-codex sandbox printed nothing}" >&2
  case $status:$out in
    *bwrap:*"RTM_NEWADDR: Operation not permitted"* | *bwrap:*"uid map: Permission denied"*) echo "codex-sandbox: AppArmor restricts user namespaces on this machine. To install Ubuntu's bubblewrap and its AppArmor profile, run: sudo sh ~/.local/share/hedge/base/codex-sandbox.sh" >&2 ;;
    124:* | 137:*) echo "codex-sandbox: Codex ended with status $status. The 20 second limit of this check gives that status, and so can another kill." >&2 ;;
    *) echo "codex-sandbox: Codex failed with status $status before it could start its sandbox. Fix the error above, then run hedge doctor." >&2 ;;
  esac
  # hedge doctor shows a check that ends with 4 as a To do line, which stops no other step.
  exit 4
fi

restricted || { echo "codex-sandbox: nothing to do. AppArmor does not restrict user namespaces here."; exit 0; }
if [ ! -x "$root/usr/bin/bwrap" ] || [ ! -e "$profile" ]; then
  command -v apt-get >/dev/null 2>&1 || { echo "codex-sandbox: install bubblewrap and its AppArmor profile bwrap-userns-restrict with your package manager, then run this again." >&2; exit 1; }
  apt-get update || echo "codex-sandbox: apt-get update failed, so this uses the package lists already here." >&2
fi
[ -x "$root/usr/bin/bwrap" ] || NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get install -y bubblewrap
if [ ! -e "$profile" ]; then
  # Take one file from apparmor-profiles. Installing it would also enforce its profiles for ping, dnsmasq and other programs.
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  (cd "$work" && apt-get -o APT::Sandbox::User=root download apparmor-profiles)
  dpkg-deb -x "$work"/apparmor-profiles_*.deb "$work/files"
  install -m 644 "$work/files/usr/share/apparmor/extra-profiles/bwrap-userns-restrict" "$profile.dpkg-new"
  # A copy that stopped halfway must not count as the profile. AppArmor skips .dpkg-new files.
  mv "$profile.dpkg-new" "$profile"
fi
apparmor_parser -r "$profile"
ready="codex-sandbox: Ubuntu's bwrap and its AppArmor profile are in place"
started=
if [ -n "${SUDO_USER:-}" ] && ! started=$(sudo -u "$SUDO_USER" -H sh "$0" --check); then
  echo "$ready, but Codex still cannot start a sandboxed command. The lines above say why." >&2
  exit 1
fi
# sudo can hide a Codex that is only on the caller's PATH, so no answer is not a success.
if [ -n "$started" ]; then echo "$ready, and Codex starts a sandboxed command."; else echo "$ready. This run found no Codex to test. Run hedge doctor to check it."; fi
