import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

type Scope = "above" | "home" | "launcher";

export type LauncherProblem = { problem: "missing" } | { problem: "sudo" } | { problem: "shared" } | { problem: "alias" } | { problem: "linked"; link: string } | { problem: "foreign" | "writable"; at: string; scope: Scope };

export type AppLauncher = { path: string; home: string } | LauncherProblem;

export type Entry = { kind: "folder" | "file" | "link" | "other"; uid: number; mode: number; links: number };

export type Account = { euid: number; inspect: (path: string) => Entry | undefined };

const root = 0;
const groupOrOthersWrite = 0o022;
const sticky = 0o1000;
const ownerExecute = 0o100;

const t3Overrides = ["T3CODE_HOME", "VITE_DEV_SERVER_URL"];

const pinnedToHome = 'unset VITE_DEV_SERVER_URL; export T3CODE_HOME="$1"; shift; cd / || exit 127; exec "$@"';

const refused = 'echo "$1" >&2; exit 127';

export const thisAccount: Account = { euid: process.geteuid?.() ?? -1, inspect: entryAt };

const reportIt = "Keep it as it is and report it as a Hedge issue";

export function launcherRefusal(launcher: LauncherProblem, then = ""): string {
  if (launcher.problem === "missing") return `T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there${then}`;
  if (launcher.problem === "alias") return "Hedge runs no ~/.t3/bin/t3, because HOME is not the real path of your home folder. Set HOME to that path, such as /Users/<you>";
  if (launcher.problem === "sudo") return "Hedge runs no ~/.t3/bin/t3 as root. Run Hedge as yourself, not with sudo";
  if (launcher.problem === "shared") return `Hedge runs no ~/.t3/bin/t3, because it is a hard link, so another file can stand in for it. ${reportIt}`;
  if (launcher.problem === "linked") return `Hedge runs only the t3 command that the T3 Code app writes to ~/.t3/bin, and ${launcher.link} is a link, so Hedge runs no t3. Hedge does not support a linked T3 home: keep it as it is and report it as a Hedge issue`;
  const { at, scope } = launcher;
  const who = launcher.problem === "foreign" ? "another account owns" : "other accounts can write";
  if (scope === "above") return `Hedge runs no ~/.t3/bin/t3, because ${who} ${at}, a folder above your home, and could change what Hedge runs. Hedge supports only a home whose folders above it only you or root can change`;
  if (scope === "launcher") return `Hedge runs no ~/.t3/bin/t3, because ${who} it and could have changed it. ${reportIt}`;
  if (launcher.problem === "foreign") return `Hedge runs no ~/.t3/bin/t3, because ${who} ${at}, so another account could have changed what is in it. ${reportIt}`;
  return `Hedge runs no ~/.t3/bin/t3, because ${who} ${at}, so another account could have changed what is in it. Make ${at} writable only by you, such as with chmod go-w ${at}${then}`;
}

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

export function appLauncherState(home: string, account: Account = thisAccount): AppLauncher {
  const base = realPath(home);
  if (base === undefined) return { problem: "missing" };
  if (!isAbsolute(home) || resolve(home) !== base) return { problem: "alias" };
  const shown = (path: string) => (path === base ? "~" : `~/${relative(base, path)}`);
  const walk = [
    ...foldersAbove(base).map((path) => ({ path, scope: "above" as const })),
    ...[base, t3Home(base), join(t3Home(base), "bin")].map((path) => ({ path, scope: "home" as const })),
    { path: appLauncher(base), scope: "launcher" as const },
  ];
  for (const { path, scope } of walk) {
    const problem = problemOf(account.inspect(path), scope, account.euid);
    if (problem === "sudo" || problem === "shared" || problem === "missing") return { problem };
    if (problem === "linked") return { problem, link: shown(path) };
    if (problem) return { problem, at: shown(path), scope };
  }
  return { path: appLauncher(base), home: t3Home(base) };
}

function problemOf(entry: Entry | undefined, scope: Scope, euid: number): LauncherProblem["problem"] | undefined {
  if (entry === undefined) return "missing";
  if (entry.kind === "link") return "linked";
  if (entry.kind !== (scope === "launcher" ? "file" : "folder")) return "missing";
  const owners = scope === "above" ? [root, euid] : [euid];
  if (!owners.includes(entry.uid)) return euid === root && scope !== "above" ? "sudo" : "foreign";
  const sharedSafely = scope === "above" && entry.uid === root && (entry.mode & sticky) !== 0;
  if ((entry.mode & groupOrOthersWrite) !== 0 && !sharedSafely) return "writable";
  if (scope === "launcher" && entry.links > 1) return "shared";
  if (scope === "launcher" && (entry.mode & ownerExecute) === 0) return "missing";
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
    return { kind, uid: stats.uid, mode: stats.mode, links: stats.nlink };
  } catch {
    return undefined;
  }
}

export function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}
