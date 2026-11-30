launchd_field() { printf '%s\n' "$1" | sed -n "s/^[[:space:]]*$2 = //p" | head -n 1; }
launchd_running() { printf '%s\n' "$1" | grep -q '^[[:space:]]*state = running$'; }

launchd_run() {
  run_label=$1
  run_marker=$2
  run_target="$domain/$run_label"
  run_said=
  if ! run_status=$(launchctl print "$run_target" 2>/dev/null); then
    run_said="launchctl print $run_target failed before the kickstart, so the proof has no run count to compare"
    return 1
  fi
  run_before=$(launchd_field "$run_status" runs)
  rm -f "$run_marker"
  if ! launchctl kickstart "$run_target" >/dev/null 2>&1; then
    run_said="launchctl kickstart $run_target failed"
    return 1
  fi
  run_tries=0
  while :; do
    run_read=
    run_status=$(launchctl print "$run_target" 2>/dev/null) && run_read=yes
    if [ -n "$run_read" ] && [ -e "$run_marker" ] && [ "$(launchd_field "$run_status" runs)" != "$run_before" ] && ! launchd_running "$run_status"; then break; fi
    [ "$run_tries" -lt "${HEDGE_PROOF_LAUNCHD_WAIT:-120}" ] || break
    sleep 1
    run_tries=$((run_tries + 1))
  done
  if [ -z "$run_read" ]; then
    run_said="launchctl print $run_target failed after the kickstart, so the proof cannot tell how the run ended"
    return 1
  fi
  run_after=$(launchd_field "$run_status" runs)
  run_running=no
  ! launchd_running "$run_status" || run_running=yes
  if [ ! -e "$run_marker" ] || [ -z "$run_after" ] || [ "$run_after" = "$run_before" ] || [ "$run_running" = yes ]; then
    run_said="launchd did not run $run_label to its end (runs ${run_before:-0} to ${run_after:-0}, marker $([ -e "$run_marker" ] && echo present || echo absent), still running: $run_running)"
    return 1
  fi
  run_exit=$(launchd_field "$run_status" "last exit code")
  run_signal=$(launchd_field "$run_status" "last terminating signal")
  run_said="launchd ran $run_label (runs ${run_before:-0} to $run_after, last exit $run_exit"
  if [ -n "$run_signal" ]; then
    run_said="launchd ran $run_label, but it ended with the signal $run_signal"
    return 1
  fi
  case "$run_exit" in
    0) run_said="$run_said)" ;;
    1)
      if ! grep -q '^hedge: no profile on this machine[.]' "$run_marker"; then
        run_said="launchd ran $run_label, but it ended with exit 1 and its log does not say \"no profile on this machine\""
        return 1
      fi
      run_said="$run_said, no profile on this machine)"
      ;;
    *)
      run_said="launchd ran $run_label, but it ended with exit ${run_exit:-unknown}"
      return 1
      ;;
  esac
}
