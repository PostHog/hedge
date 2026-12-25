import { readFileSync, writeFileSync } from "node:fs";

/** What gh 2.100.0 prints on standard error before its answer, recorded with DEBUG=1. */
export const ghDebugLog = `[git -C /home/nora/.local/share/gh/extensions/gh-stack config remote.origin.url]
* Request at 2026-12-25 19:53:20.328768366 +0100 CET m=+0.051788215
* Request to https://api.github.com/
* Request took 420.53564ms`;

/** Makes a fake gh log as the real one does: GH_DEBUG decides when it is set, else the old DEBUG with one of gh's own values. */
export function logsWhenDebugging(gh: string) {
  const script = readFileSync(gh, "utf8");
  if (!script.startsWith("#!/bin/sh\n")) throw new Error(`${gh} is not a shell script`);
  writeFileSync(gh, script.replace("#!/bin/sh\n", () => `#!/bin/sh
case "\${GH_DEBUG-from \${DEBUG-}}" in "" | 0 | false | no) ;; "from "*) case "\${DEBUG-}" in 1 | true | yes | api | oauth) debug=1 ;; esac ;; *) debug=1 ;; esac
[ -z "\${debug-}" ] || printf '%s\\n' '${ghDebugLog}' >&2
`));
}

export const debugSettings: Record<string, string>[] = [{ DEBUG: "1" }, { GH_DEBUG: "api" }, { DEBUG: "1", GH_DEBUG: "api" }];
