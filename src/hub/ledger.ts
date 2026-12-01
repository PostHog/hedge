import { join } from "node:path";

export const ledgerFile = ".local/state/hedge/decisions.jsonl";
export const ledgerPath = (home: string, file = ledgerFile) => join(home, file);
export const ledgerSsh = { connectSeconds: 10, answerMs: 20_000 };

const onTheHost = (file: string) => `"$HOME/${file}"`;

export const readLedger = (file = ledgerFile) =>
  `f=${onTheHost(file)}; if [ -e "$f" ]; then cat "$f"; else d=$(dirname "$f"); while [ ! -e "$d" ]; do d=$(dirname "$d"); done; [ -x "$d" ] || { case "$d" in "$HOME"/*) d="~/\${d#"$HOME"/}" ;; esac; printf 'cannot search %s\\n' "$d" >&2; exit 1; }; fi`;

export const appendLedger = (file = ledgerFile) =>
  `umask 077 && f=${onTheHost(file)} && mkdir -p "$(dirname "$f")" && t=$(mktemp "$f.XXXXXX") && { [ ! -s "$f" ] || [ -z "$(tail -c 1 "$f")" ] || printf '\\n' >> "$t"; } && cat >> "$t" && cat "$t" >> "$f"; s=$?; rm -f "$t"; exit $s`;
