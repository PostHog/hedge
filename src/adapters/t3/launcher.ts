import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

export type AppLauncher = { path: string } | { problem: "missing" | "unsafe" };

const t3Overrides = ["T3CODE_HOME", "VITE_DEV_SERVER_URL"];

const pinnedToHome = 'unset VITE_DEV_SERVER_URL; export T3CODE_HOME="$1"; cd "$1" || exit 127; shift; exec "$@"';

const refused = 'echo "$1" >&2; exit 127';

const linkHops = 40;

export const launcherRefusal = {
  missing: "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there",
  unsafe: "Hedge does not run ~/.t3/bin/t3, because another account can change it or a folder on its way. Remove it and open the T3 Code app once, so it writes its own t3 command there",
};

export function t3Command(home: string, platform: NodeJS.Platform, args: string[]): string[] {
  if (platform !== "darwin") return ["t3", ...args];
  const launcher = appLauncherState(home);
  return "path" in launcher ? ["/bin/sh", "-c", pinnedToHome, "t3", t3Home(home), launcher.path, ...args] : ["/bin/sh", "-c", refused, "t3", `${launcherRefusal[launcher.problem]}.`];
}

export function withoutT3Overrides(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !t3Overrides.includes(name)));
}

export function pinnedT3Environment(home: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...withoutT3Overrides(env), T3CODE_HOME: t3Home(home) };
}

export function appLauncherState(home: string, uid: number = process.getuid?.() ?? 0): AppLauncher {
  const folders: string[] = [];
  const links: Stats[] = [];
  let path = appLauncher(home);
  for (let hop = 0; hop <= linkHops; hop++) {
    const folder = realFolder(dirname(path));
    const entry = folder === undefined ? undefined : lstatSync(join(folder, basename(path)), { throwIfNoEntry: false });
    if (folder === undefined || entry === undefined) return { problem: "missing" };
    folders.push(folder);
    path = join(folder, basename(path));
    if (!entry.isSymbolicLink()) return launcherAt(path, folders, links, uid);
    links.push(entry);
    path = resolve(folder, readlinkSync(path));
  }
  return { problem: "missing" };
}

function launcherAt(path: string, folders: string[], links: Stats[], uid: number): AppLauncher {
  const file = statSync(path);
  if (!file.isFile() || !executable(path)) return { problem: "missing" };
  const ours = (stats: Stats) => stats.uid === uid || stats.uid === 0;
  const unchangeable = (stats: Stats) => ours(stats) && (stats.mode & 0o022) === 0;
  const safeFolder = (stats: Stats) => ours(stats) && ((stats.mode & 0o022) === 0 || (stats.mode & 0o1000) !== 0);
  const everyFolder = new Set(folders.flatMap(withParents));
  const safe = unchangeable(file) && links.every(ours) && [...everyFolder].every((folder) => safeFolder(statSync(folder)));
  return safe ? { path } : { problem: "unsafe" };
}

function withParents(folder: string): string[] {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...withParents(parent)];
}

function realFolder(path: string): string | undefined {
  try {
    return statSync(path).isDirectory() ? realpathSync(path) : undefined;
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
