import { join } from "node:path";

export const ledgerFile = ".local/state/hedge/decisions.jsonl";
export const ledgerPath = (home: string, file = ledgerFile) => join(home, file);
export const movedPath = (home: string) => `${ledgerPath(home)}.moved`;
export const movedCode = 75;

const onTheHost = (file: string) => `"$HOME/${file}"`;
const unlessMoved = `if [ -e "$f.moved" ]; then cat "$f.moved"; exit ${movedCode}; fi`;

export const readLedger = (file = ledgerFile) =>
  `f=${onTheHost(file)}; ${unlessMoved}; if [ -e "$f" ]; then cat "$f"; else d=$(dirname "$f"); while [ ! -e "$d" ]; do d=$(dirname "$d"); done; [ -x "$d" ] || { case "$d" in "$HOME"/*) d="~/\${d#"$HOME"/}" ;; esac; printf 'cannot search %s\\n' "$d" >&2; exit 1; }; fi`;

export const appendLedger = (file = ledgerFile) =>
  `f=${onTheHost(file)}; ${unlessMoved}; umask 077 && mkdir -p "$(dirname "$f")" && t=$(mktemp "$f.XXXXXX") && { [ ! -s "$f" ] || [ -z "$(tail -c 1 "$f")" ] || printf '\\n' >> "$t"; } && cat >> "$t" && cat "$t" >> "$f"; s=$?; rm -f "$t"; exit $s`;

export const stopWrites = (to: string) =>
  `f=${onTheHost(ledgerFile)}; m="$f.moved"; mkdir -p "$(dirname "$f")" || exit 1; if ! (set -C; printf '%s\\n' '${to}' > "$m") 2>/dev/null; then o=$(cat "$m"); [ "$o" = '${to}' ] || { printf '%s\\n' "$o"; exit ${movedCode}; }; fi; [ -e "$f" ] || (set -C; umask 077 && : > "$f") 2>/dev/null || [ -e "$f" ] || exit 1; [ -r "$f" ] || chmod 400 "$f" || exit 1; exec 3< "$f" && chmod 000 "$f" && cat <&3`;

export const resumeWrites = (to: string) => `f=${onTheHost(ledgerFile)}; m="$f.moved"; o=$(cat "$m" 2>/dev/null) || exit 0; [ "$o" = '${to}' ] || { printf '%s\\n' "$o"; exit ${movedCode}; }; chmod 600 "$f" && rm -f "$m"`;
