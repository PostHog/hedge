import { join } from "node:path";

export const ledgerFile = ".local/state/hedge/decisions.jsonl";
export const ledgerPath = (home: string, file = ledgerFile) => join(home, file);

const onTheHost = (file: string) => `"$HOME/${file}"`;

export const readLedger = (file = ledgerFile) => `f=${onTheHost(file)}; [ ! -e "$f" ] || cat "$f"`;

export const appendLedger = (file = ledgerFile) =>
  `umask 077 && f=${onTheHost(file)} && mkdir -p "$(dirname "$f")" && t=$(mktemp "$f.XXXXXX") && { [ ! -s "$f" ] || [ -z "$(tail -c 1 "$f")" ] || printf '\\n' >> "$t"; } && cat >> "$t" && cat "$t" >> "$f"; s=$?; rm -f "$t"; exit $s`;
