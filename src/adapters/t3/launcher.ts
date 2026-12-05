import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

export type LauncherProblem = { problem: "missing" } | { problem: "linked"; link: string } | { problem: "foreign" | "writable"; at: string; above: boolean };

export type AppLauncher = { path: string; home: string } | LauncherProblem;

export type Entry = { kind: "folder" | "file" | "link" | "other"; uid: number; mode: number };

export type Account = { euid: number; inspect: (path: string) => Entry | undefined };

const root = 0;
const groupOrOthersWrite = 0o022;
const sticky = 0o1000;
const ownerExecute = 0o100;

const t3Overrides = ["T3CODE_HOME", "VITE_DEV_SERVER_URL"];

const pinnedToHome = 'unset VITE_DEV_SERVER_URL; export T3CODE_HOME="$1"; shift; cd / || exit 127; exec "$@"';

const refused = 'echo "$1" >&2; exit 127';

export const thisAccount: Account = { euid: process.geteuid?.() ?? -1, inspect: entryAt };

const freshLauncher = "delete ~/.t3/bin/t3 and open the T3 Code app once, so it writes a fresh t3 command";

export function launcherRefusal(launcher: LauncherProblem): string {
  if (launcher.problem === "missing") return "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there";
  if (launcher.problem === "linked") return `Hedge runs only the t3 command that the T3 Code app writes to ~/.t3/bin, and ${launcher.link} is a link, so Hedge runs no t3. Hedge does not support a linked T3 home: keep it as it is and report it as a Hedge issue`;
  const who = launcher.problem === "foreign" ? "another account owns" : "other accounts can write";
  if (launcher.above) return `Hedge runs no ~/.t3/bin/t3, because ${who} ${launcher.at}, a folder above your home, and could change what Hedge runs. Hedge supports only a home whose folders above it only you or root can change`;
  if (launcher.problem === "foreign") return `Hedge runs no ~/.t3/bin/t3, because ${who} ${launcher.at} and could have changed it. Run Hedge as yourself, not with sudo. If you do, make ${launcher.at} yours, then ${freshLauncher}`;
  return `Hedge runs no ~/.t3/bin/t3, because ${who} ${launcher.at} and could have changed it. Make ${launcher.at} writable only by you, such as with chmod go-w ${launcher.at}, then ${freshLauncher}`;
}

export const fixedByThePerson = (launcher: LauncherProblem) => launcher.problem === "missing" || ((launcher.problem === "foreign" || launcher.problem === "writable") && !launcher.above);

export function t3Command(home: string, platform: NodeJS.Platform, args: string[], account: Account = thisAccount): string[] {
  if (platform !== "darwin") return ["t3", ...args];
  const launcher = appLauncherState(home, account);
  return "problem" in launcher ? ["/bin/sh", "-c", refused, "t3", `${launcherRefusal(launcher)}.`] : ["/bin/sh", "-c", pinnedToHome, "t3", launcher.home, launcher.path, ...args];
}

export function appLauncherRefusal(home: string): string | undefined {
  const launcher = appLauncherState(home);
  return "problem" in launcher ? `${launcherRefusal(launcher)}.` : undefined;
}

export function withoutT3Overrides(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !t3Overrides.includes(name)));
}

export function pinnedT3Environment(t3HomeDir: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...withoutT3Overrides(env), T3CODE_HOME: t3HomeDir };
}

export const realT3Home = (home: string) => t3Home(realPath(home) ?? home);

export function appLauncherState(home: string, account: Account = thisAccount): AppLauncher {
  const base = realPath(home);
  if (base === undefined) return { problem: "missing" };
  const shown = (path: string) => (path === base ? "~" : `~/${relative(base, path)}`);
  for (const folder of foldersAbove(base)) {
    const problem = problemOf(folder, "folder", account, shown, { owners: [root, account.euid], above: true });
    if (problem) return problem;
  }
  for (const [path, kind] of [[base, "folder"], [t3Home(base), "folder"], [join(t3Home(base), "bin"), "folder"], [appLauncher(base), "file"]] as const) {
    const problem = problemOf(path, kind, account, shown, { owners: [account.euid], above: false });
    if (problem) return problem;
  }
  return { path: appLauncher(base), home: t3Home(base) };
}

type Trust = { owners: number[]; above: boolean };

function problemOf(path: string, kind: Entry["kind"], account: Account, shown: (path: string) => string, trust: Trust): LauncherProblem | undefined {
  const entry = account.inspect(path);
  if (entry === undefined) return { problem: "missing" };
  if (entry.kind === "link") return { problem: "linked", link: shown(path) };
  if (!trust.owners.includes(entry.uid)) return { problem: "foreign", at: shown(path), above: trust.above };
  const sharedSafely = trust.above && entry.uid === root && (entry.mode & sticky) !== 0;
  if ((entry.mode & groupOrOthersWrite) !== 0 && !sharedSafely) return { problem: "writable", at: shown(path), above: trust.above };
  if (entry.kind !== kind || (kind === "file" && (entry.mode & ownerExecute) === 0)) return { problem: "missing" };
  return undefined;
}

function foldersAbove(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [...foldersAbove(parent), parent];
}

function entryAt(path: string): Entry | undefined {
  try {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats) return undefined;
    const kind = stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "folder" : stats.isFile() ? "file" : "other";
    return { kind, uid: stats.uid, mode: stats.mode };
  } catch {
    return undefined;
  }
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}
