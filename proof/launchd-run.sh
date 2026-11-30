#!/bin/sh
set -u

domain=$1
label=$2
marker=$3
target="$domain/$label"

field() { printf '%s\n' "$1" | sed -n "s/^[[:space:]]*$2 = //p" | head -n 1; }

refuse() {
  printf '%s\n' "$1"
  printf '   launchd status of %s:\n' "$label"
  printf '%s\n' "${status:-}" | grep -E '^[[:space:]]*(state|runs|pid|last exit code|last terminating signal) = ' | sed 's/^[[:space:]]*/     /' || true
  printf '   its log: %s\n' "$([ -e "$marker" ] && printf '%s bytes' "$(wc -c <"$marker" | tr -d ' ')" || echo absent)"
  exit 1
}

number() { case "$1" in '' | *[!0-9]*) return 1 ;; esac; }

tries=0
another_try() {
  [ "$tries" -lt "${HEDGE_PROOF_LAUNCHD_WAIT:-120}" ] || return 1
  sleep 1
  tries=$((tries + 1))
}

status=
while :; do
  status=$(launchctl print "$target" 2>/dev/null) || refuse "launchctl print $target failed before the kickstart, so the proof has no run count to compare"
  before=$(field "$status" runs)
  if number "$before" && [ "$(field "$status" state)" = "not running" ]; then break; fi
  another_try || refuse "launchctl print $target showed no run count, or the job did not stop, before the kickstart"
done
rm -f "$marker"
[ ! -e "$marker" ] || refuse "the proof could not empty the marker $marker before the kickstart"
launchctl kickstart "$target" >/dev/null 2>&1 || refuse "launchctl kickstart $target failed"
while :; do
  read_ok=
  status=$(launchctl print "$target" 2>/dev/null) && read_ok=yes
  if [ -n "$read_ok" ] && [ -e "$marker" ] && [ "$(field "$status" runs)" != "$before" ] && [ "$(field "$status" state)" = "not running" ]; then break; fi
  another_try || break
done
[ -n "$read_ok" ] || refuse "launchctl print $target failed after the kickstart, so the proof cannot tell how the run ended"
after=$(field "$status" runs)
state=$(field "$status" state)
if [ ! -e "$marker" ] || ! number "$after" || [ "$after" -le "$before" ] || [ "$state" != "not running" ]; then
  refuse "launchd did not run $label to its end (runs $before to ${after:-0}, marker $([ -e "$marker" ] && echo present || echo absent), state: ${state:-unknown})"
fi
exit_code=$(field "$status" "last exit code")
signal=$(field "$status" "last terminating signal")
[ -z "$signal" ] || refuse "launchd ran $label, but it ended with the signal $signal"
case "$exit_code" in
  0) printf 'launchd ran %s (runs %s to %s, last exit 0)\n' "$label" "$before" "$after" ;;
  1)
    [ "$after" -eq $((before + 1)) ] || refuse "launchd ran $label more than once (runs $before to $after), so its exit 1 and its log may come from different runs"
    grep -q '^hedge: no profile on this machine[.]' "$marker" || refuse "launchd ran $label, but it ended with exit 1 and its log does not say \"no profile on this machine\""
    printf 'launchd ran %s (runs %s to %s, last exit 1, no profile on this machine)\n' "$label" "$before" "$after"
    ;;
  *) refuse "launchd ran $label, but it ended with exit ${exit_code:-unknown}" ;;
esac
