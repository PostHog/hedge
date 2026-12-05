import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

export type LauncherProblem = { problem: "missing" } | { problem: "unsafe"; changeable: string };

export type AppLauncher = { path: string; checked: string[] } | LauncherProblem;

const t3Overrides = ["T3CODE_HOME", "VITE_DEV_SERVER_URL"];

const aclWrite = "^ *[0-9]+: .* allow ([a-z_]+,)*(write|append|writeattr|writeextattr|writesecurity|chown|delete|add_file|add_subdirectory|delete_child)(,| |$)";

const pinnedToHome = [
  'unset VITE_DEV_SERVER_URL; export T3CODE_HOME="$1"; checks=$2; shift 2',
  'while [ "$checks" -gt 0 ]; do',
  '  if [ "$(/usr/bin/uname -s)" = Darwin ]; then',
  '    listed=$(/bin/ls -lde "$1") || { echo "Hedge cannot read who may change $1." >&2; exit 127; }',
  `    if printf "%s\\n" "$listed" | /usr/bin/grep -Eq '${aclWrite}'; then echo "${launcherRefusal({ problem: "unsafe", changeable: "$1" })}." >&2; exit 127; fi`,
  "  fi",
  "  checks=$((checks - 1)); shift",
  "done",
  'cd / || exit 127; exec "$@"',
].join("\n");

const refused = 'echo "$1" >&2; exit 127';

const linkHops = 40;

export function launcherRefusal(launcher: LauncherProblem): string {
  return launcher.problem === "missing"
    ? "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there"
    : `Hedge does not run ~/.t3/bin/t3, because another account can change ${launcher.changeable}. Make it yours and writable only by you`;
}

export function t3Command(home: string, platform: NodeJS.Platform, args: string[]): string[] {
  if (platform !== "darwin") return ["t3", ...args];
  const launcher = appLauncherState(home);
  return "path" in launcher ? ["/bin/sh", "-c", pinnedToHome, "t3", t3Home(home), String(launcher.checked.length), ...launcher.checked, launcher.path, ...args] : ["/bin/sh", "-c", refused, "t3", `${launcherRefusal(launcher)}.`];
}

export function withoutT3Overrides(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !t3Overrides.includes(name)));
}

export function pinnedT3Environment(home: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...withoutT3Overrides(env), T3CODE_HOME: t3Home(home) };
}

export function appLauncherState(home: string, uid: number = process.getuid?.() ?? 0): AppLauncher {
  const folders: string[] = [];
  const links: string[] = [];
  let path = appLauncher(home);
  for (let hop = 0; hop <= linkHops; hop++) {
    const folder = realFolder(dirname(path));
    const entry = folder === undefined ? undefined : lstatSync(join(folder, basename(path)), { throwIfNoEntry: false });
    if (folder === undefined || entry === undefined) return { problem: "missing" };
    folders.push(folder);
    path = join(folder, basename(path));
    if (!entry.isSymbolicLink()) return launcherAt(path, folders, links, uid);
    links.push(path);
    const target = readlinkSync(path);
    path = isAbsolute(target) ? target : `${folder}/${target}`;
  }
  return { problem: "missing" };
}

function launcherAt(path: string, folders: string[], links: string[], uid: number): AppLauncher {
  const file = statSync(path);
  if (!file.isFile() || !executable(path)) return { problem: "missing" };
  const ours = (stats: Stats) => stats.uid === uid || stats.uid === 0;
  const unchangeable = (stats: Stats) => ours(stats) && (stats.mode & 0o022) === 0;
  const safeFolder = (stats: Stats) => ours(stats) && ((stats.mode & 0o022) === 0 || (stats.mode & 0o1000) !== 0);
  const checks: [string, boolean][] = [[path, unchangeable(file)], ...links.map((link): [string, boolean] => [link, ours(lstatSync(link))]), ...[...new Set(folders.flatMap(withParents))].map((folder): [string, boolean] => [folder, safeFolder(statSync(folder))])];
  const changeable = checks.find(([, safe]) => !safe)?.[0];
  return changeable === undefined ? { path, checked: checks.map(([at]) => at) } : { problem: "unsafe", changeable };
}

function withParents(folder: string): string[] {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...withParents(parent)];
}

function realFolder(path: string): string | undefined {
  try {
    return statSync(path).isDirectory() ? realpathSync.native(path) : undefined;
  } catch {
    return undefined;
  }
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
