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
  # Codex skips a bwrap below the current directory, except below /.
  cd /
  out=$(timeout 20 "$codex" sandbox -P :read-only -- true 2>&1) && exit 0
  printf '%s\n' "$out" >&2
  # 4 tells hedge doctor that this waits for a person. An older Codex without -P or a broken config.toml is not AppArmor's doing.
  case $out in *bwrap:*) exit 4 ;; esac
  exit 0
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
if [ -n "${SUDO_USER:-}" ] && ! sudo -u "$SUDO_USER" -H sh "$0" --check; then
  echo "codex-sandbox: Ubuntu's bwrap and its AppArmor profile are in place, but Codex still cannot start a sandboxed command. The line above says why." >&2
  exit 1
fi
echo "codex-sandbox: on. Codex uses Ubuntu's bwrap with its AppArmor profile, unless another bwrap comes first on your PATH. Run hedge doctor to check it."
