import { expect } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sandbox } from "./get-sh.ts";

type SandboxMaker = (os: "Darwin", options?: { without?: string[] }) => Sandbox;
type Chip = "apple" | "intel" | "rosetta";
type DeveloperTools = "installed" | "missing" | "without git";
type MacOptions = { chip?: Chip; tools?: DeveloperTools; gh?: boolean; bun?: boolean };

export const releases = {
  arm64: { gh: "gh_2.106.0_macOS_arm64", ghSum: "22b2b723dfbc69b6022b1b08604ff51c0db5aa8b6774b4ced1a47b8413a995d6", bun: "bun-darwin-aarch64", bunSum: "c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510" },
  x86_64: { gh: "gh_2.106.0_macOS_amd64", ghSum: "f43a04a5ffe0717e2e39d7591cbc50db24c6c38d09d0ea4998be27cd197758e3", bun: "bun-darwin-x64", bunSum: "50a3491f73abc2fe81673171a85762d3bc2cc1680ccecadd983de99adf77977e" },
} as const;
export const ghUrl = (name: string) => `https://github.com/cli/cli/releases/download/v2.106.0/${name}.zip`;
export const bunUrl = (name: string) => `https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/${name}.zip`;
export const toolsStop = "Hedge: Hedge needs Apple's Command Line Tools, and they are not installed. get.sh asked macOS to install them: finish the window that opens, then run the same command again. If no window opens, run xcode-select --install.\n";
export const toolsRefused = 'Hedge: Hedge needs Apple\'s Command Line Tools with a git that runs, and macOS refused to install them: xcode-select: error: command line tools are already installed, use "Software Update" in System Settings to install updates. Repair them, or choose a working folder with xcode-select --switch, then run the same command again.\n';
const appleGitShim = `echo "xcode-select: note: No developer tools were found, requesting install." >&2; exit 1`;

function macTools(box: Sandbox, chip: Chip, tools: DeveloperTools) {
  box.stub("uname", `case "$1" in -s|"") echo Darwin ;; -m) echo ${chip === "apple" ? "arm64" : "x86_64"} ;; *) echo "usage: uname [-amnoprsv]" >&2; exit 1 ;; esac`);
  const translated = { apple: "echo 0", rosetta: "echo 1", intel: `echo "sysctl: unknown oid '$2'" >&2; exit 1` }[chip];
  box.stub("sysctl", `[ "$1" = -n ] && [ $# -eq 2 ] || { echo "usage: sysctl [-n] name" >&2; exit 1; }
case "$2" in sysctl.proc_translated) ${translated} ;; *) echo "sysctl: unknown oid '$2'" >&2; exit 1 ;; esac`);
  const developerDir = join(box.root, "CommandLineTools");
  if (tools !== "missing") mkdirSync(join(developerDir, "usr/bin"), { recursive: true });
  if (tools === "installed") symlinkSync(Bun.which("git") ?? "/usr/bin/git", join(developerDir, "usr/bin/git"));
  else box.stub("git", appleGitShim);
  box.stub("xcode-select", `case "$1" in
  -p) ${tools === "missing" ? `echo "xcode-select: error: unable to get active developer directory, use \\\`sudo xcode-select --switch path/to/Xcode.app\\\` to set one (or see \\\`man xcode-select\\\`)" >&2; exit 2` : `echo "${developerDir}"`} ;;
  --install) ${tools === "missing" ? `echo "xcode-select: note: install requested for command line developer tools"` : `echo 'xcode-select: error: command line tools are already installed, use "Software Update" in System Settings to install updates' >&2; exit 1`} ;;
  *) echo "xcode-select: error: invalid argument '$1'" >&2; exit 1 ;;
esac`);
  for (const forbidden of ["brew", "sudo", "installer", "open"]) box.stub(forbidden, `echo "${forbidden}: get.sh on a Mac must not run me" >&2; exit 1`);
  const standins = join(box.root, "standins");
  writeFileSync(standins, "");
  box.stub("shasum", `[ "$1" = -a ] && [ "$2" = 256 ] && [ $# -eq 3 ] || { echo "fake shasum: only -a 256 <file>" >&2; exit 2; }
[ -f "$3" ] || { echo "shasum: $3: No such file or directory" >&2; exit 1; }
sum=$(sha256sum "$3" | cut -c1-64)
while read -r fixture release; do [ "$sum" != "$fixture" ] || sum=$release; done < "${standins}"
printf '%s  %s\n' "$sum" "$3"`);
  box.stub("ditto", `[ "$1" = -x ] && [ "$2" = -k ] && [ $# -eq 4 ] || { echo "fake ditto: only -x -k <zip> <dir>" >&2; exit 1; }
python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$3" "$4" || { echo "ditto: Couldn't read PKZip signature" >&2; exit 1; }`);
  return { standins };
}

const zips = mkdtempSync(join(tmpdir(), "hedge-mac-releases-"));
process.on("exit", () => rmSync(zips, { recursive: true, force: true }));
const built = new Map<string, { zip: string; sum: string }>();
let zipCount = 0;

function releaseZip(entry: string, body: string) {
  const key = `${entry}\n${body}`;
  const cached = built.get(key);
  if (cached && existsSync(cached.zip)) return cached;
  const zip = join(zips, `${zipCount++}.zip`);
  const made = Bun.spawnSync(["python3", "-I", "-c", "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z: z.writestr(sys.argv[2], sys.argv[3])", zip, entry, body]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  const result = { zip, sum: new Bun.CryptoHasher("sha256").update(readFileSync(zip)).digest("hex") };
  built.set(key, result);
  return result;
}

export const standInBun = '#!/bin/sh\nexec "$HOME/../fake-bun" "$@"\n';

export function serveRelease(box: Sandbox, standins: string | undefined, url: string, entry: string, body: string, releaseSum: string) {
  const { zip, sum } = releaseZip(entry, body);
  if (standins) appendFileSync(standins, `${sum} ${releaseSum}\n`);
  box.serve(url, zip);
}

export function macBox(sandbox: SandboxMaker, options: MacOptions = {}) {
  const { chip = "apple", tools = "installed", gh = true, bun = true } = options;
  const box = sandbox("Darwin", bun ? {} : { without: ["bun"] });
  const { standins } = macTools(box, chip, tools);
  if (gh) box.stub("gh", "exit 0");
  box.stub("launchctl", `[ "$1" = list ] || { echo "launchctl: this Mac has no launchd fake for $1" >&2; exit 1; }
printf 'PID\\tStatus\\tLabel\\n'`);
  for (const release of Object.values(releases)) {
    serveRelease(box, standins, ghUrl(release.gh), `${release.gh}/bin/gh`, `#!/bin/sh\necho "gh version 2.106.0 (stand-in for ${release.gh})"\n`, release.ghSum);
    serveRelease(box, standins, bunUrl(release.bun), `${release.bun}/bun`, standInBun, release.bunSum);
  }
  return box;
}

export function launchd(box: Sandbox, options: { failDisable?: string[]; keepRunning?: string[]; printDisabledFails?: boolean } = {}) {
  const loaded = join(box.root, "loaded");
  const disabled = join(box.root, "disabled");
  const agents = join(box.home, "Library/LaunchAgents");
  writeFileSync(disabled, "");
  writeFileSync(loaded, "");
  box.stub("launchctl", `domain="gui/$(id -u)"
label=\${2##*/}
case "$1" in
  bootout|disable|print) case "$2" in "$domain"/*) ;; *) echo "Could not find domain for \${2%/*}" >&2; exit 125 ;; esac ;;
  print-disabled) [ "$2" = "$domain" ] || { echo "Could not find domain for $2" >&2; exit 125; } ;;
esac
case "$1" in
  list) printf 'PID\\tStatus\\tLabel\\n'; while IFS= read -r job; do printf -- '-\\t0\\t%s\\n' "$job"; done < "${loaded}" ;;
  bootout) case " ${(options.keepRunning ?? []).join(" ")} " in *" $label "*) exit 5 ;; esac; grep -vx "$label" "${loaded}" > "${loaded}.new"; mv "${loaded}.new" "${loaded}" ;;
  disable) case " ${(options.failDisable ?? []).join(" ")} " in *" $label "*) exit 1 ;; esac; echo "$label" >> "${disabled}" ;;
  print) grep -qx "$label" "${loaded}" || exit 113 ;;
  print-disabled) echo 'disabled services = {'; while read -r off; do printf '\\t"%s" => disabled\\n' "$off"; done < "${disabled}"; echo '}'; ${options.printDisabledFails ? "exit 1" : ":"} ;;
esac`);
  const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).sort();
  const login = () => {
    const off = lines(disabled);
    const fresh = readdirSync(agents).map((plist) => plist.replace(/\.plist$/, "")).filter((label) => !off.includes(label)).sort();
    writeFileSync(loaded, [...fresh, ""].join("\n"));
    return fresh;
  };
  const state = () => ({ loaded: lines(loaded), off: lines(disabled) });
  return { loaded, agents, login, state };
}

export function expectJobs(jobs: ReturnType<typeof launchd>, now: { loaded: string[]; off: string[] }, nextLogin: string[]) {
  expect(jobs.state()).toEqual(now);
  expect(jobs.login()).toEqual(nextLogin);
}

export function earlierJobs(box: Sandbox, options: { failDisable?: string[]; keepRunning?: string[]; printDisabledFails?: boolean } = {}) {
  const jobs = launchd(box, options);
  mkdirSync(jobs.agents, { recursive: true });
  for (const label of ["dev.fleet.nightly", "dev.hedge.update", "com.apple.other", "com.fleet.mcphub"]) writeFileSync(join(jobs.agents, `${label}.plist`), "<plist/>\n");
  writeFileSync(jobs.loaded, "dev.fleet.nightly\ndev.hedge.update\ncom.fleet.mcphub\ncom.apple.other\n");
  return jobs;
}
